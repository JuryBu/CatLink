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
import android.os.SystemClock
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
import java.net.InetSocketAddress
import java.net.Socket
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

    @Volatile
    private lateinit var spec: RemoteSessionConfig.SessionLaunchSpec
    private lateinit var store: RelayConfigStore
    private lateinit var gesturePrefs: RemoteGesturePrefs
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
    @Volatile
    private var activeLanProbeSocket: Socket? = null
    private val sessionGeneration = AtomicLong(0L)
    private var surfaceReady = false
    private val released = AtomicBoolean(false)
    private val lanAutoFallbackAttempted = AtomicBoolean(false)
    private var isActivityInForeground = false
    private var heartbeatLoopRunning = false
    private var lastActivityMarkMs = 0L
    private lateinit var idleGuard: RemoteIdleGuard

    // Remote privacy screen state (synced via toggle RPC & realtime WS events)
    @Volatile
    private var privacyActive = false
    private var privacyMode = RemoteSessionConfig.PrivacyMode.NONE
    private var privacyToggling = false
    private var pendingPrivacyTargetEnabled: Boolean? = null
    private val privacyRequestSeq = AtomicLong(0L)
    private var lastSteadyStatusBase: String? = null

    // Viewport & exact coordinate state
    private var stageWidthPx = 0f
    private var stageHeightPx = 0f
    private var streamWidth = 2560
    private var streamHeight = 1600
    private var viewportTransform = RemoteCoordinateMapper.ViewportTransform()
    private var navSide = RemoteAntiMisclickLayout.SystemNavSide.NONE
    private var effectiveDeadZonePx = 0f
    private var navBottomInsetPx = 0
    private var imeBottomInsetPx = 0
    private var keyboardBottomMarginPx = 0

    // Interactive views
    private lateinit var rootLayout: FrameLayout
    private lateinit var videoStage: FrameLayout
    private lateinit var surfaceView: SurfaceView
    private lateinit var edgeGlowLeft: View
    private lateinit var edgeGlowTop: View
    private lateinit var edgeGlowRight: View
    private lateinit var edgeGlowBottom: View
    private lateinit var topHudRow: LinearLayout
    private lateinit var statusPill: TextView
    private lateinit var zoomPill: TextView
    private lateinit var idleWarningBanner: TextView
    private lateinit var antiMisclickRail: RemoteAntiMisclickRail
    private lateinit var virtualMouseView: RemoteVirtualMouseView
    private lateinit var keyboardPanel: RemoteKeyboardPanel
    private var qualityDrawer: RemoteQualityDrawer? = null
    private var selectionBubble: LinearLayout? = null

    private var keyboardVisible = false
    private var keyboardAutoOpened = false
    private var userManuallyClosedImeWhileEditable = false
    private var lastTapProbeX = Float.NaN
    private var lastTapProbeY = Float.NaN
    private var lastDirectClickStreamPoint: RemoteCoordinateMapper.StreamPoint? = null
    private var manualCloseSuppressAnchorX = Float.NaN
    private var manualCloseSuppressAnchorY = Float.NaN
    private var manualCloseSuppressUntilMs = 0L
    private var pendingInputFocusRunnable: Runnable? = null
    private val inputFocusQuerySeq = AtomicLong(0L)
    private var lastSelectionAnchor = RemoteCoordinateMapper.ViewPoint(0f, 0f)

    // Touch & gesture state
    private lateinit var scaleDetector: ScaleGestureDetector
    private lateinit var gestureLogic: RemoteGestureLogic
    private lateinit var edgeAutoPanner: RemoteEdgeAutoPanner
    private var edgeAutoPanRunning = false
    private var lastLeftDragX = Float.NaN
    private var lastLeftDragY = Float.NaN
    private var scalePrevFocusX = 0f
    private var scalePrevFocusY = 0f
    private var touchSlopPx = 18f
    private var activePointerCount = 0
    private var isMultiTouchGesture = false
    private var longPressRunnable: Runnable? = null
    private var rubberBandActive = false
    private var oneXPanHintShown = false

    private val density by lazy { resources.displayMetrics.density }
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    // Fallback clipboard sync polling (realtime pushes handle immediate updates with 0 delay)
    private val clipboardPollRunnable = object : Runnable {
        override fun run() {
            if (released.get() || isFinishing || isDestroyed || !isActivityInForeground) return
            if (spec.clipboardAutoSync && engine?.isConnected() == true) {
                submitBgSafe { clipboardBridge.pullPcClipboardToPhone() }
            }
            mainHandler.postDelayed(this, 8000L)
        }
    }

    // Event-driven exact-deadline idle & background auto-disconnect evaluator (zero wasted wakeups)
    private val idleGuardTickRunnable = Runnable {
        if (released.get() || isFinishing || isDestroyed || !::idleGuard.isInitialized) return@Runnable
        evaluateAndRescheduleIdleGuard()
    }

    // Animation-frame loop for smooth edge auto-panning while left-hold dragging near viewport edges
    private val edgeAutoPanFrameRunnable = object : Runnable {
        override fun run() {
            if (!edgeAutoPanRunning) return
            if (released.get() || isFinishing || isDestroyed ||
                !::spec.isInitialized ||
                !::videoStage.isInitialized ||
                !::gestureLogic.isInitialized ||
                !::edgeAutoPanner.isInitialized ||
                !gestureLogic.isLeftHoldDragActive() ||
                spec.viewOnly ||
                spec.touchMode != RemoteSessionConfig.TouchControlMode.DIRECT ||
                !lastLeftDragX.isFinite() ||
                !lastLeftDragY.isFinite()
            ) {
                stopEdgeAutoPan()
                return
            }

            val insets = currentEdgeAutoPanInsets()
            val (canPanX, canPanY) = computeOverflowPanAvailability()
            if (!canPanX && !canPanY) {
                pauseEdgeAutoPan()
                return
            }

            val step = edgeAutoPanner.step(
                x = lastLeftDragX,
                y = lastLeftDragY,
                viewWidth = stageWidthPx,
                viewHeight = stageHeightPx,
                nowMs = SystemClock.elapsedRealtime(),
                insets = insets,
            )

            if (!step.inEdgeZone) {
                pauseEdgeAutoPan()
                return
            }

            if (step.isPanning) {
                val reqDx = if (canPanX) step.panDx else 0f
                val reqDy = if (canPanY) step.panDy else 0f
                if (reqDx == 0f && reqDy == 0f) {
                    pauseEdgeAutoPan()
                    return
                }
                val prevPanX = viewportTransform.panX
                val prevPanY = viewportTransform.panY
                val panRes = RemoteCoordinateMapper.panViewportBy(
                    transform = viewportTransform,
                    viewWidth = stageWidthPx,
                    viewHeight = stageHeightPx,
                    streamWidth = streamWidth,
                    streamHeight = streamHeight,
                    dx = reqDx,
                    dy = reqDy,
                )
                if (panRes.moved) {
                    viewportTransform = panRes.transform
                    applySurfaceGeometry()
                    val pt = mapStagePointToStream(lastLeftDragX, lastLeftDragY)
                    engine?.sendAbsoluteMousePosition(pt)
                    markUserActivity()
                    val actualDx = panRes.transform.panX - prevPanX
                    val actualDy = panRes.transform.panY - prevPanY
                    if (hasRemainingEdgeAutoPanRoomAt(lastLeftDragX, lastLeftDragY, insets)) {
                        updateEdgeGlows(
                            left = actualDx > 0.05f,
                            top = actualDy > 0.05f,
                            right = actualDx < -0.05f,
                            bottom = actualDy < -0.05f,
                        )
                        videoStage.postOnAnimation(this)
                    } else {
                        pauseEdgeAutoPan()
                    }
                } else {
                    pauseEdgeAutoPan()
                }
                return
            }

            hideEdgeGlows()
            if (hasRemainingEdgeAutoPanRoomAt(lastLeftDragX, lastLeftDragY, insets)) {
                videoStage.postOnAnimation(this)
            } else {
                pauseEdgeAutoPan()
            }
        }
    }

    // Lightweight foreground active-session heartbeat (stops immediately on background or disconnect)
    private val remoteHeartbeatRunnable = object : Runnable {
        override fun run() {
            if (released.get() || isFinishing || isDestroyed || !isActivityInForeground) {
                heartbeatLoopRunning = false
                return
            }
            if (engine?.isConnected() == true) {
                val curSpec = spec
                clipboardBridge.sendRemoteHeartbeat(curSpec.deviceId, curSpec.sessionId)
                mainHandler.postDelayed(this, REMOTE_HEARTBEAT_INTERVAL_MS)
            } else {
                heartbeatLoopRunning = false
            }
        }
    }

    // Real-time host clipboard & privacy-state push listener directly from RelayPushService (LAN & 5G)
    private val realtimeEventListener: (String) -> Unit = { rawJson ->
        if (!released.get() && ::spec.isInitialized) {
            try {
                val root = JSONObject(rawJson)
                when (root.optString("type")) {
                    "remote_clipboard" -> {
                        if (spec.clipboardAutoSync) {
                            val data = root.optJSONObject("data")
                            val text = data?.optString("text", "").orEmpty()
                            val origin = data?.optString("origin_device_id", "").orEmpty()
                            if (text.isNotEmpty() && clipboardBridge.applyRealtimeHostClipboard(text, origin)) {
                                CatLinkDiagLogger.log("INFO", "RemoteClip", "Applied realtime host clipboard (${text.length} chars)")
                            }
                        }
                    }

                    "remote_privacy_state" -> {
                        val event = RemoteClipboardBridge.parsePrivacyStateEvent(rawJson)
                        if (event != null) {
                            val seqAtEvent = privacyRequestSeq.get()
                            mainHandler.post {
                                if (released.get() || isFinishing || isDestroyed || !::spec.isInitialized) return@post
                                if (event.deviceId.isNotEmpty() && !event.deviceId.equals(spec.deviceId, ignoreCase = true)) {
                                    return@post
                                }
                                val hasNewerInFlightToggle = privacyToggling && privacyRequestSeq.get() != seqAtEvent
                                if (!hasNewerInFlightToggle) {
                                    privacyActive = event.privacyActive
                                    privacyMode = if (event.privacyActive) {
                                        event.privacyMode
                                    } else {
                                        RemoteSessionConfig.PrivacyMode.NONE
                                    }
                                    if (!privacyToggling ||
                                        event.privacyLost ||
                                        pendingPrivacyTargetEnabled == event.privacyActive
                                    ) {
                                        privacyToggling = false
                                        pendingPrivacyTargetEnabled = null
                                    }
                                    spec = spec.copy(
                                        privacySupported = true,
                                        privacyActive = privacyActive,
                                        privacyMode = privacyMode,
                                    )
                                    if (::antiMisclickRail.isInitialized) {
                                        antiMisclickRail.setPrivacyState(privacyActive, toggling = privacyToggling)
                                    }
                                    refreshStatusPillPrivacyBadge()
                                }
                                val alertMsg = if (event.privacyLost || !event.warning.isNullOrBlank()) {
                                    RemoteClipboardBridge.formatPrivacyWarning(
                                        event.warning ?: event.reason,
                                        privacyLost = event.privacyLost,
                                    )
                                } else {
                                    null
                                }
                                CatLinkDiagLogger.log(
                                    if (!alertMsg.isNullOrBlank()) "WARN" else "INFO",
                                    "RemotePrivacy",
                                    "Realtime state device=${event.deviceId.ifEmpty { spec.deviceId }} active=$privacyActive mode=${privacyMode.wireValue} lost=${event.privacyLost} reason=${event.reason.orEmpty()} warning=${alertMsg.orEmpty()}"
                                )
                                if (!alertMsg.isNullOrBlank()) {
                                    showLongToast(alertMsg)
                                }
                            }
                        }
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
        gesturePrefs = RemoteGesturePrefs(this)
        spec = gesturePrefs.resolveAndPersistForLaunch(rawSpec, parsed)
        privacyActive = spec.privacyActive
        privacyMode = if (spec.privacyActive) spec.privacyMode else RemoteSessionConfig.PrivacyMode.NONE
        privacyToggling = false
        pendingPrivacyTargetEnabled = null
        lastSteadyStatusBase = null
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
        gestureLogic = RemoteGestureLogic(
            touchSlopPx = touchSlopPx,
            doubleTapSlopPx = dp(RemoteGestureLogic.DOUBLE_TAP_SLOP_DP),
            doubleClickSnapSlopPx = dp(RemoteGestureLogic.DOUBLE_CLICK_SNAP_SLOP_DP),
            doubleTapDragSlopPx = maxOf(
                touchSlopPx * 1.5f,
                dp(RemoteGestureLogic.DOUBLE_TAP_DRAG_SLOP_MIN_DP),
            ),
        )
        edgeAutoPanner = RemoteEdgeAutoPanner(density = density)
        val initNowMs = SystemClock.elapsedRealtime()
        lastActivityMarkMs = initNowMs
        idleGuard = RemoteIdleGuard(
            idleTimeoutMin = spec.idleAutoDisconnectMin,
            bgGraceSec = spec.bgAutoDisconnectSec,
            initialNowMs = initNowMs,
            callbacks = object : RemoteIdleGuard.Callbacks {
                override fun onIdleWarning(remainingSec: Int) {
                    if (released.get() || isFinishing || isDestroyed || !::idleWarningBanner.isInitialized) return
                    idleWarningBanner.text = "长时间未操作，${remainingSec}s 后自动断开释放电脑 · 点此继续"
                    idleWarningBanner.visibility = View.VISIBLE
                }

                override fun onIdleWarningCleared() {
                    if (::idleWarningBanner.isInitialized) {
                        idleWarningBanner.visibility = View.GONE
                    }
                }

                override fun onIdleTimeout() {
                    if (::idleWarningBanner.isInitialized) {
                        idleWarningBanner.visibility = View.GONE
                    }
                    CatLinkDiagLogger.log(
                        "INFO",
                        "RemoteIdle",
                        "Foreground idle timeout (${spec.idleAutoDisconnectMin}m), releasing PC immediately"
                    )
                    showShortToast("长时间未操作，已自动断开并释放电脑占用")
                    disconnectAndFinish(releaseGpuImmediately = true)
                }

                override fun onBackgroundTimeout() {
                    if (::idleWarningBanner.isInitialized) {
                        idleWarningBanner.visibility = View.GONE
                    }
                    CatLinkDiagLogger.log(
                        "INFO",
                        "RemoteIdle",
                        "Background grace timeout (${spec.bgAutoDisconnectSec}s), releasing PC immediately"
                    )
                    disconnectAndFinish(releaseGpuImmediately = true)
                }
            },
        )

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
        privacyRequestSeq.incrementAndGet()
        privacyToggling = false
        pendingPrivacyTargetEnabled = null
        if (parsed.deviceId.equals(spec.deviceId, ignoreCase = true) &&
            parsed.sessionId == spec.sessionId &&
            engine != null
        ) {
            privacyActive = parsed.privacyActive
            privacyMode = if (parsed.privacyActive) parsed.privacyMode else RemoteSessionConfig.PrivacyMode.NONE
            spec = spec.copy(
                privacySupported = parsed.privacySupported || spec.privacySupported,
                privacyActive = privacyActive,
                privacyMode = privacyMode,
                recommendedAppName = parsed.recommendedAppName.ifEmpty { spec.recommendedAppName },
            )
            if (::antiMisclickRail.isInitialized) {
                antiMisclickRail.setPrivacyState(privacyActive, toggling = false)
            }
            refreshStatusPillPrivacyBadge()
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
        cancelPendingInputFocusProbe()
        releaseActiveLeftDragIfNeeded()
        userManuallyClosedImeWhileEditable = false
        clearManualCloseSuppressAnchor()
        lastTapProbeX = Float.NaN
        lastTapProbeY = Float.NaN
        lastDirectClickStreamPoint = null
        setKeyboardPanelVisible(false)
        oneXPanHintShown = false

        spec = gesturePrefs.resolveAndPersistForLaunch(rawSpec, parsed)
        privacyActive = spec.privacyActive
        privacyMode = if (spec.privacyActive) spec.privacyMode else RemoteSessionConfig.PrivacyMode.NONE
        privacyToggling = false
        pendingPrivacyTargetEnabled = null
        lastSteadyStatusBase = null
        lanAutoFallbackAttempted.set(false)
        val nowMs = SystemClock.elapsedRealtime()
        lastActivityMarkMs = nowMs
        if (::idleGuard.isInitialized) {
            idleGuard.updateIdleTimeoutMin(spec.idleAutoDisconnectMin, nowMs)
            idleGuard.updateBgGraceSec(spec.bgAutoDisconnectSec)
            idleGuard.reset(nowMs)
            evaluateAndRescheduleIdleGuard()
        }
        if (::idleWarningBanner.isInitialized) {
            idleWarningBanner.visibility = View.GONE
        }
        streamWidth = spec.width
        streamHeight = spec.height
        viewportTransform = RemoteCoordinateMapper.ViewportTransform()
        statusPill.text = "正在连接 ${spec.deviceName}..."
        updateZoomPillText()
        virtualMouseView.visibility = if (spec.virtualMouseEnabled && !spec.viewOnly) View.VISIBLE else View.GONE
        antiMisclickRail.updatePlacement(spec.railDock, navSide, effectiveDeadZonePx)
        antiMisclickRail.setPrivacyState(privacyActive, false)
        updateIdleWarningBannerLayout()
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

    @SuppressLint("ClickableViewAccessibility", "RtlHardcoded")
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
                stopEdgeAutoPan()
                clearDirectTapAnchor()
                stageWidthPx = w
                stageHeightPx = h
                applySurfaceGeometry()
                virtualMouseView.post { virtualMouseView.clampIntoSafeBounds() }
                if (::keyboardPanel.isInitialized) {
                    applyKeyboardBottomInset(keyboardBottomMarginPx)
                }
            }
        }
        rootLayout.addView(
            videoStage,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
        )

        // 1b. Subtle 6dp edge-glow indicators shown only along actively auto-panning viewport edges
        val glowThicknessPx = dpInt(6f).coerceAtLeast(1)
        edgeGlowLeft = buildEdgeGlowView(GradientDrawable.Orientation.LEFT_RIGHT)
        edgeGlowTop = buildEdgeGlowView(GradientDrawable.Orientation.TOP_BOTTOM)
        edgeGlowRight = buildEdgeGlowView(GradientDrawable.Orientation.RIGHT_LEFT)
        edgeGlowBottom = buildEdgeGlowView(GradientDrawable.Orientation.BOTTOM_TOP)
        rootLayout.addView(
            edgeGlowLeft,
            FrameLayout.LayoutParams(glowThicknessPx, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.LEFT),
        )
        rootLayout.addView(
            edgeGlowTop,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, glowThicknessPx, Gravity.TOP),
        )
        rootLayout.addView(
            edgeGlowRight,
            FrameLayout.LayoutParams(glowThicknessPx, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.RIGHT),
        )
        rootLayout.addView(
            edgeGlowBottom,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, glowThicknessPx, Gravity.BOTTOM),
        )

        // 2. Top lightweight telemetry/status pill + quick zoom preset chip (1.0x / 1.5x / 2.0x)
        topHudRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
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
        zoomPill = TextView(this).apply {
            textSize = 11f
            setPadding(dpInt(9f), dpInt(4f), dpInt(9f), dpInt(4f))
            setOnClickListener {
                val nextScale = when {
                    viewportTransform.scale < 1.35f -> 1.5f
                    viewportTransform.scale < 1.85f -> 2.0f
                    else -> 1.0f
                }
                applyQuickZoom(nextScale)
            }
        }
        updateZoomPillText()
        topHudRow.addView(statusPill)
        topHudRow.addView(
            zoomPill,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { marginStart = dpInt(6f) }
        )
        rootLayout.addView(
            topHudRow,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL,
            ).apply { topMargin = dpInt(8f) }
        )

        // 3. Zero-drift 4-corner adaptive floating virtual mouse overlay
        virtualMouseView = RemoteVirtualMouseView(this, object : RemoteVirtualMouseView.Listener {
            override fun onTipMoved(tipViewX: Float, tipViewY: Float) {
                markUserActivity()
                if (spec.viewOnly) return
                clearDirectTapAnchor()
                val mapped = mapStagePointToStream(tipViewX, tipViewY)
                engine?.sendAbsoluteMousePosition(mapped)
            }

            override fun onLeftButton(down: Boolean, tipViewX: Float, tipViewY: Float) {
                markUserActivity()
                if (spec.viewOnly && down) return
                dismissSelectionBubble()
                clearDirectTapAnchor()
                val mapped = mapStagePointToStream(tipViewX, tipViewY)
                engine?.sendAbsoluteMousePosition(mapped)
                engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down)
            }

            override fun onRightClick(tipViewX: Float, tipViewY: Float) {
                markUserActivity()
                if (spec.viewOnly) return
                dismissSelectionBubble()
                clearDirectTapAnchor()
                val mapped = mapStagePointToStream(tipViewX, tipViewY)
                engine?.sendRightClickAt(mapped)
            }

            override fun onScrollVertical(wheelDelta: Short) {
                markUserActivity()
                if (spec.viewOnly) return
                clearDirectTapAnchor()
                engine?.sendHighResScroll(wheelDelta)
            }

            override fun onDragSelectionReleased(tipViewX: Float, tipViewY: Float) {
                markUserActivity()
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
            applySizeScale(spec.virtualMouseSize)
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
                markUserActivity()
                openQualityDrawer()
            }

            override fun onToggleKeyboard() {
                markUserActivity()
                if (!spec.viewOnly) {
                    if (keyboardVisible) {
                        setKeyboardPanelVisible(false, manualClose = true)
                    } else {
                        userManuallyClosedImeWhileEditable = false
                        clearManualCloseSuppressAnchor()
                        setKeyboardPanelVisible(true)
                        if (keyboardPanel.hasUnsentImeText()) {
                            keyboardPanel.openPhoneImeDirectly()
                        }
                    }
                } else {
                    showShortToast("当前为仅观看模式，可在操控面板解除")
                }
            }

            override fun onToggleVirtualMouse() {
                markUserActivity()
                if (spec.viewOnly) {
                    showShortToast("当前为仅观看模式")
                    return
                }
                val next = virtualMouseView.visibility != View.VISIBLE
                clearDirectTapAnchor()
                if (!next) {
                    virtualMouseView.resetInteractionState()
                }
                spec = spec.copy(virtualMouseEnabled = next)
                virtualMouseView.visibility = if (next) View.VISIBLE else View.GONE
                if (next) virtualMouseView.setExpanded(true)
            }

            override fun onPastePhoneClipboard() {
                markUserActivity()
                if (!spec.viewOnly) {
                    pastePhoneClipboardToPc()
                }
            }

            override fun onScreenshot() {
                markUserActivity()
                if (!spec.viewOnly) {
                    val snip = RemoteKeyboardLayout.defaultShortcuts().first { it.id == "snip" }
                    engine?.sendShortcutCombo(snip)
                    showShortToast("已触发电脑区域截图 (Win+Shift+S)")
                }
            }

            override fun onShowDesktop() {
                markUserActivity()
                if (!spec.viewOnly) {
                    val winD = RemoteKeyboardLayout.defaultShortcuts().first { it.id == "win_d" }
                    engine?.sendShortcutCombo(winD)
                }
            }

            override fun onTogglePrivacy() {
                markUserActivity()
                handleTogglePrivacy()
            }

            override fun onDisconnect() {
                disconnectAndFinish(releaseGpuImmediately = false)
            }

            override fun onExpandedStateChanged(
                expanded: Boolean,
                effectiveDock: RemoteAntiMisclickLayout.EffectiveRailDock,
            ) {
                // Keep status pill legible while expanded TOP rail sits cleanly below it
                topHudRow.alpha = if (expanded && effectiveDock == RemoteAntiMisclickLayout.EffectiveRailDock.TOP) {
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
                markUserActivity()
                if (spec.viewOnly) return
                engine?.sendKeyTap(vkCode, modifiers)
            }

            override fun onModifierHoldChanged(modBit: Byte, down: Boolean, activeMask: Byte) {
                markUserActivity()
                if (spec.viewOnly) return
                engine?.sendModifierHold(modBit, down, activeMask)
            }

            override fun onSendShortcut(combo: RemoteKeyboardLayout.ShortcutCombo) {
                markUserActivity()
                if (spec.viewOnly) return
                engine?.sendShortcutCombo(combo)
                if (combo.id == "copy" || combo.id == "cut" || combo.id == "ime_copy") {
                    schedulePullPcClipboardToast()
                }
            }

            override fun onSendMultilineText(text: String, sendEnter: Boolean) {
                markUserActivity()
                if (spec.viewOnly) return
                engine?.sendMultilineUtf8Text(text, sendFinalEnter = sendEnter)
            }

            override fun onPastePhoneClipboard() {
                markUserActivity()
                if (spec.viewOnly) return
                pastePhoneClipboardToPc()
            }

            override fun onImeDraftActivity() {
                markUserActivity()
            }

            override fun onDismissPanel() {
                markUserActivity()
                setKeyboardPanelVisible(false, manualClose = true)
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

        // 6. Clickable idle countdown warning pill directly below the top HUD
        idleWarningBanner = TextView(this).apply {
            text = ""
            textSize = 11.5f
            setTextColor(Color.parseColor("#FEF3C7"))
            gravity = Gravity.CENTER
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(16f)
                setColor(Color.parseColor("#EB78350F"))
                setStroke(dpInt(1.2f), Color.parseColor("#CCFBBF24"))
            }
            elevation = dp(15f)
            setPadding(dpInt(14f), dpInt(6f), dpInt(14f), dpInt(6f))
            visibility = View.GONE
            setOnClickListener {
                markUserActivity(forceImmediate = true)
                showShortToast("已继续保持远控连接")
            }
        }
        rootLayout.addView(
            idleWarningBanner,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL,
            ).apply { topMargin = dpInt(42f) }
        )

        setContentView(rootLayout)

        // Live WindowInsets listener: detect Android 3-button nav bar side, true pixel thickness, and soft IME height
        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val navBarsIgnoring = insets.getInsetsIgnoringVisibility(WindowInsetsCompat.Type.navigationBars())
            val navBottom = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
            val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
            val effectiveBottom = maxOf(navBottom, imeBottom)
            val isLand = resources.displayMetrics.widthPixels >= resources.displayMetrics.heightPixels
            val detected = RemoteAntiMisclickLayout.detectSystemNavSide(
                navInsetLeftPx = navBarsIgnoring.left,
                navInsetRightPx = navBarsIgnoring.right,
                navInsetBottomPx = navBarsIgnoring.bottom,
                isLandscape = isLand,
            )
            val rawSideInset = when (detected) {
                RemoteAntiMisclickLayout.SystemNavSide.LEFT -> navBarsIgnoring.left.toFloat()
                RemoteAntiMisclickLayout.SystemNavSide.RIGHT -> navBarsIgnoring.right.toFloat()
                RemoteAntiMisclickLayout.SystemNavSide.BOTTOM -> navBarsIgnoring.bottom.toFloat()
                RemoteAntiMisclickLayout.SystemNavSide.NONE -> 0f
            }
            val nextDeadZone = maxOf(dp(RemoteAntiMisclickLayout.NAV_DEAD_ZONE_DP.toFloat()), rawSideInset)
            val navLayoutChanged = detected != navSide ||
                abs(nextDeadZone - effectiveDeadZonePx) > 1f ||
                navBarsIgnoring.bottom != navBottomInsetPx ||
                antiMisclickRail.childCount == 0
            val imeOrBottomChanged = imeBottom != imeBottomInsetPx ||
                effectiveBottom != keyboardBottomMarginPx
            if (navLayoutChanged || imeOrBottomChanged) {
                navSide = detected
                effectiveDeadZonePx = nextDeadZone
                navBottomInsetPx = navBarsIgnoring.bottom
                imeBottomInsetPx = imeBottom
                keyboardBottomMarginPx = effectiveBottom
                if (navLayoutChanged) {
                    antiMisclickRail.updatePlacement(spec.railDock, navSide, effectiveDeadZonePx)
                    updateIdleWarningBannerLayout()
                    updateEdgeGlowMargins()
                    virtualMouseView.post { virtualMouseView.clampIntoSafeBounds() }
                }
                applyKeyboardBottomInset(effectiveBottom)
            } else if (::keyboardPanel.isInitialized && rootLayout.height > 0) {
                keyboardPanel.updateAvailableHeightForIme(rootLayout.height - effectiveBottom)
            }
            insets
        }
        ViewCompat.requestApplyInsets(rootLayout)
        antiMisclickRail.updatePlacement(spec.railDock, navSide, effectiveDeadZonePx)
        antiMisclickRail.setPrivacyState(privacyActive, privacyToggling)
        updateIdleWarningBannerLayout()
        updateEdgeGlowMargins()
        applyKeyboardBottomInset(keyboardBottomMarginPx)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setupTouchAndGestures() {
        scaleDetector = ScaleGestureDetector(this, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
                if (activePointerCount < 2 || !isMultiTouchGesture || gestureLogic.isLeftHoldDragActive()) return false
                scalePrevFocusX = detector.focusX
                scalePrevFocusY = detector.focusY
                return true
            }

            override fun onScale(detector: ScaleGestureDetector): Boolean {
                if (activePointerCount < 2 || !isMultiTouchGesture || gestureLogic.isLeftHoldDragActive()) return false
                val dPanX = detector.focusX - scalePrevFocusX
                val dPanY = detector.focusY - scalePrevFocusY
                scalePrevFocusX = detector.focusX
                scalePrevFocusY = detector.focusY
                surfaceView.animate().cancel()
                rubberBandActive = false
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
                updateZoomPillText()
                clearDirectTapAnchor()
                gestureLogic.onScaleGestureMoved()
                return true
            }
        })
        scaleDetector.isQuickScaleEnabled = false
        scaleDetector.isStylusScaleEnabled = false

        videoStage.setOnTouchListener { _, ev ->
            markUserActivity()
            activePointerCount = when (ev.actionMasked) {
                MotionEvent.ACTION_POINTER_UP -> (ev.pointerCount - 1).coerceAtLeast(0)
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> 0
                else -> ev.pointerCount
            }
            if (ev.actionMasked == MotionEvent.ACTION_POINTER_DOWN) {
                // Transition to multi-touch & release any active left-hold drag BEFORE feeding scaleDetector
                // so ACTION_POINTER_DOWN is never dropped and the first pinch frame never jumps or gets rejected.
                handleMultiTouchPointerDown(ev)
                scaleDetector.onTouchEvent(ev)
                return@setOnTouchListener true
            }
            scaleDetector.onTouchEvent(ev)
            handleStageTouch(ev)
            true
        }
    }

    private fun handleMultiTouchPointerDown(ev: MotionEvent) {
        stopEdgeAutoPan()
        lastDirectClickStreamPoint = null
        isMultiTouchGesture = true
        val midX = if (ev.pointerCount >= 2) (ev.getX(0) + ev.getX(1)) * 0.5f else ev.x
        val midY = if (ev.pointerCount >= 2) (ev.getY(0) + ev.getY(1)) * 0.5f else ev.y
        dispatchGestureActions(
            gestureLogic.onMultiTouchPointerDown(
                pointerCount = ev.pointerCount,
                midX = midX,
                midY = midY,
            )
        )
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

    private fun currentGestureConfig(): RemoteGestureLogic.GestureConfig =
        RemoteGestureLogic.GestureConfig(
            viewOnly = spec.viewOnly,
            touchMode = spec.touchMode,
            singleFingerDragMode = spec.singleFingerDragMode,
            doubleTapDragMode = spec.doubleTapDragMode,
            longPressDragEnabled = spec.longPressDragEnabled,
        )

    private fun handleStageTouch(ev: MotionEvent) {
        markUserActivity()
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                if (rubberBandActive) {
                    surfaceView.animate().cancel()
                    rubberBandActive = false
                    applySurfaceGeometry()
                }
                dismissSelectionBubble()
                isMultiTouchGesture = false
                val actions = gestureLogic.onSingleDown(
                    x = ev.x,
                    y = ev.y,
                    nowMs = ev.eventTime,
                    insideNavDeadZone = isInsideNavDeadZone(ev.x, ev.y),
                    config = currentGestureConfig(),
                )
                dispatchGestureActions(actions)
            }

            MotionEvent.ACTION_POINTER_DOWN -> {
                handleMultiTouchPointerDown(ev)
            }

            MotionEvent.ACTION_MOVE -> {
                if (isMultiTouchGesture && ev.pointerCount >= 2) {
                    val midX = (ev.getX(0) + ev.getX(1)) * 0.5f
                    val midY = (ev.getY(0) + ev.getY(1)) * 0.5f
                    val delta = gestureLogic.onMultiTouchMove(
                        pointerCount = ev.pointerCount,
                        midX = midX,
                        midY = midY,
                    )
                    if (ev.pointerCount == 2 && !scaleDetector.isInProgress) {
                        if (viewportTransform.scale > 1.02f) {
                            val panRes = RemoteCoordinateMapper.panViewportBy(
                                transform = viewportTransform,
                                viewWidth = stageWidthPx,
                                viewHeight = stageHeightPx,
                                streamWidth = streamWidth,
                                streamHeight = streamHeight,
                                dx = delta.dx,
                                dy = delta.dy,
                            )
                            viewportTransform = panRes.transform
                            if (panRes.moved) {
                                clearDirectTapAnchor()
                            }
                            applySurfaceGeometry()
                        } else if (!spec.viewOnly && !gestureLogic.hasHadThreeOrMoreFingers() && abs(delta.dy) >= 2f) {
                            // Two-finger vertical drag at 1x -> smooth high-res Windows scroll wheel
                            val scrollDelta = (delta.dy * 1.8f).roundToInt().coerceIn(-360, 360).toShort()
                            engine?.sendHighResScroll(scrollDelta)
                        }
                    }
                    return
                }

                if (!isMultiTouchGesture) {
                    val actions = gestureLogic.onSingleMove(
                        x = ev.x,
                        y = ev.y,
                        config = currentGestureConfig(),
                    )
                    dispatchGestureActions(actions)
                }
            }

            MotionEvent.ACTION_POINTER_UP -> {
                val rightClickAnchor = gestureLogic.onMultiTouchPointerUp(
                    pointerCount = ev.pointerCount,
                    config = currentGestureConfig(),
                )
                if (rightClickAnchor != null && !isInsideNavDeadZone(rightClickAnchor.x, rightClickAnchor.y)) {
                    val pt = mapStagePointToStream(rightClickAnchor.x, rightClickAnchor.y)
                    if (pt.insideContent) {
                        engine?.sendRightClickAt(pt)
                    }
                }
                if (ev.pointerCount >= 3) {
                    val upIdx = ev.actionIndex
                    var sumX = 0f
                    var sumY = 0f
                    var picked = 0
                    for (i in 0 until ev.pointerCount) {
                        if (i == upIdx) continue
                        sumX += ev.getX(i)
                        sumY += ev.getY(i)
                        picked++
                        if (picked == 2) break
                    }
                    if (picked == 2) {
                        gestureLogic.syncMultiTouchMidpoint(sumX * 0.5f, sumY * 0.5f)
                    }
                }
            }

            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                val actions = gestureLogic.onSingleUpOrCancel(
                    x = ev.x,
                    y = ev.y,
                    nowMs = ev.eventTime,
                    isCancel = ev.actionMasked == MotionEvent.ACTION_CANCEL,
                    config = currentGestureConfig(),
                )
                dispatchGestureActions(actions)
                isMultiTouchGesture = false
            }
        }
    }

    private fun dispatchGestureActions(actions: List<RemoteGestureLogic.GestureAction>) {
        for (action in actions) {
            when (action) {
                is RemoteGestureLogic.GestureAction.ScheduleLongPress -> {
                    cancelPendingLongPress()
                    val lpTask = Runnable {
                        val next = gestureLogic.onLongPressTimeout(currentGestureConfig())
                        dispatchGestureActions(next)
                    }
                    longPressRunnable = lpTask
                    mainHandler.postDelayed(lpTask, RemoteGestureLogic.LONG_PRESS_TIMEOUT_MS)
                }

                RemoteGestureLogic.GestureAction.CancelLongPress -> {
                    cancelPendingLongPress()
                }

                RemoteGestureLogic.GestureAction.CancelInputFocusProbe -> {
                    cancelPendingInputFocusProbe()
                }

                is RemoteGestureLogic.GestureAction.StartLeftHoldDrag -> {
                    stopEdgeAutoPan()
                    if (spec.viewOnly) {
                        lastLeftDragX = Float.NaN
                        lastLeftDragY = Float.NaN
                        gestureLogic.abortActiveDrag()
                        continue
                    }
                    if (spec.touchMode == RemoteSessionConfig.TouchControlMode.DIRECT) {
                        val pt = mapStagePointToStream(action.downX, action.downY)
                        if (!pt.insideContent) {
                            lastLeftDragX = Float.NaN
                            lastLeftDragY = Float.NaN
                            gestureLogic.abortActiveDrag()
                            continue
                        }
                        lastLeftDragX = action.downX
                        lastLeftDragY = action.downY
                        edgeAutoPanner.onDragStart(
                            startX = action.downX,
                            startY = action.downY,
                            viewWidth = stageWidthPx,
                            viewHeight = stageHeightPx,
                            insets = currentEdgeAutoPanInsets(),
                        )
                        val haptic = when (action.trigger) {
                            RemoteGestureLogic.DragTrigger.LONG_PRESS -> HapticFeedbackConstants.LONG_PRESS
                            RemoteGestureLogic.DragTrigger.DOUBLE_TAP_HOLD,
                            RemoteGestureLogic.DragTrigger.SINGLE_LEFT_DRAG -> HapticFeedbackConstants.CLOCK_TICK
                        }
                        videoStage.performHapticFeedback(haptic)
                        engine?.sendAbsoluteMousePosition(pt)
                        engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = true)
                    } else {
                        lastLeftDragX = Float.NaN
                        lastLeftDragY = Float.NaN
                        val haptic = if (action.trigger == RemoteGestureLogic.DragTrigger.LONG_PRESS) {
                            HapticFeedbackConstants.LONG_PRESS
                        } else {
                            HapticFeedbackConstants.CLOCK_TICK
                        }
                        videoStage.performHapticFeedback(haptic)
                        engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = true)
                    }
                    if (action.trigger == RemoteGestureLogic.DragTrigger.LONG_PRESS) {
                        showShortToast("划选模式：拖动选中文字，松手自动弹复制菜单")
                    }
                }

                is RemoteGestureLogic.GestureAction.MoveLeftHoldDrag -> {
                    if (spec.viewOnly || !gestureLogic.isLeftHoldDragActive()) {
                        stopEdgeAutoPan()
                        continue
                    }
                    if (spec.touchMode == RemoteSessionConfig.TouchControlMode.TRACKPAD) {
                        stopEdgeAutoPan()
                        engine?.sendRelativeMouseMove(action.dx * 1.35f, action.dy * 1.35f)
                    } else {
                        lastLeftDragX = action.x
                        lastLeftDragY = action.y
                        val pt = mapStagePointToStream(action.x, action.y)
                        engine?.sendAbsoluteMousePosition(pt)
                        updateEdgeAutoPanForDragPointer(action.x, action.y)
                    }
                }

                is RemoteGestureLogic.GestureAction.EndLeftHoldDrag -> {
                    stopEdgeAutoPan()
                    lastLeftDragX = Float.NaN
                    lastLeftDragY = Float.NaN
                    if (spec.touchMode == RemoteSessionConfig.TouchControlMode.DIRECT) {
                        val pt = mapStagePointToStream(action.x, action.y)
                        engine?.sendAbsoluteMousePosition(pt)
                    }
                    engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
                    if (action.showSelectionBubble) {
                        showSelectionBubbleNear(action.x, action.y)
                    }
                }

                is RemoteGestureLogic.GestureAction.PanScreen -> {
                    val panRes = RemoteCoordinateMapper.panViewportBy(
                        transform = viewportTransform,
                        viewWidth = stageWidthPx,
                        viewHeight = stageHeightPx,
                        streamWidth = streamWidth,
                        streamHeight = streamHeight,
                        dx = action.dx,
                        dy = action.dy,
                    )
                    if (panRes.hasAnyPanRoom) {
                        rubberBandActive = false
                        viewportTransform = panRes.transform
                        if (panRes.moved) {
                            clearDirectTapAnchor()
                        }
                        applySurfaceGeometry()
                    } else {
                        // Subtle rubber-band feedback at 1.0x when screen is completely filled
                        val maxBounce = dp(18f)
                        val offX = (action.totalDx * 0.14f).coerceIn(-maxBounce, maxBounce)
                        val offY = (action.totalDy * 0.14f).coerceIn(-maxBounce, maxBounce)
                        rubberBandActive = true
                        surfaceView.translationX = viewportTransform.panX + offX
                        surfaceView.translationY = viewportTransform.panY + offY
                        if (!oneXPanHintShown && hypot(action.totalDx, action.totalDy) > dp(48f)) {
                            oneXPanHintShown = true
                            showShortToast("当前 1.0x 已全览，双指放大或点顶部倍率即可自由平移")
                        }
                    }
                }

                RemoteGestureLogic.GestureAction.EndPanScreen -> {
                    if (rubberBandActive) {
                        rubberBandActive = false
                        surfaceView.animate()
                            .translationX(viewportTransform.panX)
                            .translationY(viewportTransform.panY)
                            .setDuration(160L)
                            .start()
                    }
                }

                is RemoteGestureLogic.GestureAction.MoveCursorAbsolute -> {
                    if (!spec.viewOnly) {
                        val pt = mapStagePointToStream(action.x, action.y)
                        engine?.sendAbsoluteMousePosition(pt)
                    }
                }

                is RemoteGestureLogic.GestureAction.MoveCursorRelative -> {
                    if (!spec.viewOnly) {
                        engine?.sendRelativeMouseMove(action.dx * 1.35f, action.dy * 1.35f)
                    }
                }

                is RemoteGestureLogic.GestureAction.SendLeftClick -> {
                    if (spec.viewOnly) continue
                    var clickSent = false
                    if (spec.touchMode == RemoteSessionConfig.TouchControlMode.DIRECT) {
                        val cachedAnchor = if (action.tapCount >= 2) lastDirectClickStreamPoint else null
                        val pt = if (cachedAnchor != null &&
                            cachedAnchor.insideContent &&
                            cachedAnchor.refWidth == streamWidth &&
                            cachedAnchor.refHeight == streamHeight
                        ) {
                            cachedAnchor
                        } else {
                            mapStagePointToStream(action.x, action.y)
                        }
                        if (pt.insideContent) {
                            lastDirectClickStreamPoint = pt
                            engine?.sendLeftClickAt(pt)
                            clickSent = true
                        } else {
                            clearDirectTapAnchor()
                        }
                    } else {
                        lastDirectClickStreamPoint = null
                        engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = true)
                        engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
                        clickSent = true
                    }
                    if (clickSent) {
                        scheduleInputFocusProbe(action.x, action.y, tapCount = action.tapCount)
                    }
                }
            }
        }
    }

    private fun buildEdgeGlowView(orientation: GradientDrawable.Orientation): View =
        View(this).apply {
            background = GradientDrawable(
                orientation,
                intArrayOf(
                    Color.parseColor("#8838BDF8"),
                    Color.parseColor("#0038BDF8"),
                ),
            )
            visibility = View.GONE
            isClickable = false
            isFocusable = false
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }

    private fun currentEdgeAutoPanInsets(): RemoteEdgeAutoPanner.EdgeInsets {
        return RemoteEdgeAutoPanner.computeInsetsForNav(
            navSide = navSide,
            effectiveDeadZonePx = effectiveDeadZonePx,
            navBottomInsetPx = navBottomInsetPx,
        )
    }

    private fun updateEdgeGlowMargins() {
        if (!::edgeGlowLeft.isInitialized) return
        val insets = currentEdgeAutoPanInsets()
        val leftMarginPx = insets.leftPx.roundToInt().coerceAtLeast(0)
        val topMarginPx = insets.topPx.roundToInt().coerceAtLeast(0)
        val rightMarginPx = insets.rightPx.roundToInt().coerceAtLeast(0)
        val bottomMarginPx = insets.bottomPx.roundToInt().coerceAtLeast(0)

        fun applyMargins(view: View, l: Int, t: Int, r: Int, b: Int) {
            val lp = view.layoutParams as? FrameLayout.LayoutParams ?: return
            if (lp.leftMargin != l || lp.topMargin != t || lp.rightMargin != r || lp.bottomMargin != b) {
                lp.leftMargin = l
                lp.topMargin = t
                lp.rightMargin = r
                lp.bottomMargin = b
                view.layoutParams = lp
            }
        }

        applyMargins(edgeGlowLeft, leftMarginPx, topMarginPx, 0, bottomMarginPx)
        applyMargins(edgeGlowRight, 0, topMarginPx, rightMarginPx, bottomMarginPx)
        applyMargins(edgeGlowTop, leftMarginPx, topMarginPx, rightMarginPx, 0)
        applyMargins(edgeGlowBottom, leftMarginPx, 0, rightMarginPx, bottomMarginPx)
    }

    private fun updateEdgeGlows(left: Boolean, top: Boolean, right: Boolean, bottom: Boolean) {
        if (!::edgeGlowLeft.isInitialized) return
        val leftVis = if (left) View.VISIBLE else View.GONE
        val topVis = if (top) View.VISIBLE else View.GONE
        val rightVis = if (right) View.VISIBLE else View.GONE
        val bottomVis = if (bottom) View.VISIBLE else View.GONE
        if (edgeGlowLeft.visibility != leftVis) edgeGlowLeft.visibility = leftVis
        if (edgeGlowTop.visibility != topVis) edgeGlowTop.visibility = topVis
        if (edgeGlowRight.visibility != rightVis) edgeGlowRight.visibility = rightVis
        if (edgeGlowBottom.visibility != bottomVis) edgeGlowBottom.visibility = bottomVis
    }

    private fun hideEdgeGlows() {
        updateEdgeGlows(left = false, top = false, right = false, bottom = false)
    }

    private fun computeOverflowPanAvailability(): Pair<Boolean, Boolean> {
        if (stageWidthPx <= 0f || stageHeightPx <= 0f || viewportTransform.scale <= 1.02f) {
            return false to false
        }
        val base = RemoteCoordinateMapper.computeBaseFitRect(
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val (maxPanX, maxPanY) = RemoteCoordinateMapper.maxPanBounds(
            scale = viewportTransform.scale,
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val canPanX = base.width * viewportTransform.scale > stageWidthPx + 1f && maxPanX > 1f
        val canPanY = base.height * viewportTransform.scale > stageHeightPx + 1f && maxPanY > 1f
        return canPanX to canPanY
    }

    private fun hasRemainingEdgeAutoPanRoomForHit(hit: RemoteEdgeAutoPanner.EdgeZoneHit): Boolean {
        if (!hit.inAnyEdge) return false
        val (canPanX, canPanY) = computeOverflowPanAvailability()
        if (!canPanX && !canPanY) return false
        val (maxPanX, maxPanY) = RemoteCoordinateMapper.maxPanBounds(
            scale = viewportTransform.scale,
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        val roomLeft = hit.inLeft && canPanX && viewportTransform.panX < maxPanX - 0.5f
        val roomRight = hit.inRight && canPanX && viewportTransform.panX > -maxPanX + 0.5f
        val roomTop = hit.inTop && canPanY && viewportTransform.panY < maxPanY - 0.5f
        val roomBottom = hit.inBottom && canPanY && viewportTransform.panY > -maxPanY + 0.5f
        return roomLeft || roomRight || roomTop || roomBottom
    }

    private fun hasRemainingEdgeAutoPanRoomAt(
        x: Float,
        y: Float,
        insets: RemoteEdgeAutoPanner.EdgeInsets,
    ): Boolean {
        if (!::edgeAutoPanner.isInitialized) return false
        val hit = edgeAutoPanner.evaluateEffectiveEdgeZone(
            x = x,
            y = y,
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            insets = insets,
        )
        return hasRemainingEdgeAutoPanRoomForHit(hit)
    }

    private fun updateEdgeAutoPanForDragPointer(x: Float, y: Float) {
        if (released.get() || isFinishing || isDestroyed ||
            !::spec.isInitialized ||
            !::videoStage.isInitialized ||
            !::edgeAutoPanner.isInitialized ||
            !::gestureLogic.isInitialized ||
            !gestureLogic.isLeftHoldDragActive() ||
            spec.viewOnly ||
            spec.touchMode != RemoteSessionConfig.TouchControlMode.DIRECT
        ) {
            stopEdgeAutoPan()
            return
        }
        val insets = currentEdgeAutoPanInsets()
        val effectiveHit = edgeAutoPanner.evaluateEffectiveEdgeZone(
            x = x,
            y = y,
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            insets = insets,
        )
        if (effectiveHit.inAnyEdge && hasRemainingEdgeAutoPanRoomForHit(effectiveHit)) {
            if (!edgeAutoPanRunning) {
                edgeAutoPanRunning = true
                edgeAutoPanner.resetDwell()
                videoStage.removeCallbacks(edgeAutoPanFrameRunnable)
                videoStage.postOnAnimation(edgeAutoPanFrameRunnable)
            }
        } else {
            pauseEdgeAutoPan()
        }
    }

    private fun pauseEdgeAutoPan() {
        edgeAutoPanRunning = false
        if (::videoStage.isInitialized) {
            videoStage.removeCallbacks(edgeAutoPanFrameRunnable)
        }
        if (::edgeAutoPanner.isInitialized) {
            edgeAutoPanner.resetDwell()
        }
        hideEdgeGlows()
    }

    private fun stopEdgeAutoPan() {
        edgeAutoPanRunning = false
        if (::videoStage.isInitialized) {
            videoStage.removeCallbacks(edgeAutoPanFrameRunnable)
        }
        if (::edgeAutoPanner.isInitialized) {
            edgeAutoPanner.reset()
        }
        hideEdgeGlows()
    }

    private fun releaseActiveLeftDragIfNeeded() {
        stopEdgeAutoPan()
        lastDirectClickStreamPoint = null
        lastLeftDragX = Float.NaN
        lastLeftDragY = Float.NaN
        cancelPendingLongPress()
        if (::gestureLogic.isInitialized) {
            if (gestureLogic.isLeftHoldDragActive()) {
                engine?.sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
            }
            gestureLogic.resetAll()
        }
        if (::virtualMouseView.isInitialized) {
            virtualMouseView.resetInteractionState()
        }
        if (rubberBandActive) {
            rubberBandActive = false
            if (::surfaceView.isInitialized) {
                surfaceView.animate().cancel()
                applySurfaceGeometry()
            }
        }
        activePointerCount = 0
        isMultiTouchGesture = false
    }

    private fun cancelPendingLongPress() {
        longPressRunnable?.let { mainHandler.removeCallbacks(it) }
        longPressRunnable = null
    }

    private fun cancelPendingInputFocusProbe() {
        pendingInputFocusRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingInputFocusRunnable = null
        inputFocusQuerySeq.incrementAndGet()
    }

    private fun clearManualCloseSuppressAnchor() {
        manualCloseSuppressAnchorX = Float.NaN
        manualCloseSuppressAnchorY = Float.NaN
        manualCloseSuppressUntilMs = 0L
    }

    private fun scheduleInputFocusProbe(tapX: Float, tapY: Float, tapCount: Int = 1) {
        if (!spec.autoKeyboardOnInput || spec.viewOnly || engine?.isConnected() != true) return
        if (!RemoteClipboardBridge.isValidTargetHostId(spec.deviceId)) return
        lastTapProbeX = tapX
        lastTapProbeY = tapY
        val nowMs = SystemClock.elapsedRealtime()
        val nearManualCloseAnchor = !manualCloseSuppressAnchorX.isNaN() &&
            !manualCloseSuppressAnchorY.isNaN() &&
            hypot(tapX - manualCloseSuppressAnchorX, tapY - manualCloseSuppressAnchorY) <= dp(MANUAL_CLOSE_SUPPRESS_RADIUS_DP)
        if (userManuallyClosedImeWhileEditable && nearManualCloseAnchor) {
            // Stay silent when the user re-taps the same area right after manually closing IME
            return
        }
        if (!nearManualCloseAnchor) {
            userManuallyClosedImeWhileEditable = false
            clearManualCloseSuppressAnchor()
        } else if (nowMs < manualCloseSuppressUntilMs) {
            return
        }
        cancelPendingInputFocusProbe()
        val seq = inputFocusQuerySeq.incrementAndGet()
        val hostId = spec.deviceId
        val probeDelayMs = RemoteClipboardBridge.resolveInputFocusProbeDelayMs(tapCount)
        val task = Runnable {
            pendingInputFocusRunnable = null
            if (released.get() || isFinishing || isDestroyed) return@Runnable
            if (!spec.autoKeyboardOnInput || spec.viewOnly || engine?.isConnected() != true) return@Runnable
            if (seq != inputFocusQuerySeq.get()) return@Runnable
            clipboardBridge.queryInputFocus(hostId, sessionId = spec.sessionId) { editable, _ ->
                mainHandler.post {
                    if (released.get() || isFinishing || isDestroyed) return@post
                    if (seq != inputFocusQuerySeq.get()) return@post
                    if (!spec.autoKeyboardOnInput || spec.viewOnly) return@post
                    handleInputFocusProbeResult(editable)
                }
            }
        }
        pendingInputFocusRunnable = task
        mainHandler.postDelayed(task, probeDelayMs)
    }

    private fun handleInputFocusProbeResult(editable: Boolean?) {
        when (editable) {
            true -> {
                if (!keyboardVisible && qualityDrawer == null && !userManuallyClosedImeWhileEditable) {
                    openPhoneImeForAutoInput()
                }
            }
            false -> {
                userManuallyClosedImeWhileEditable = false
                clearManualCloseSuppressAnchor()
                if (keyboardVisible && keyboardAutoOpened && !keyboardPanel.hasUnsentImeText()) {
                    setKeyboardPanelVisible(false, manualClose = false)
                }
            }
            null -> {
                // Legacy Bridge or transient timeout: silently ignore
            }
        }
    }

    private fun openPhoneImeForAutoInput() {
        if (spec.viewOnly) return
        dismissSelectionBubble()
        setKeyboardPanelVisible(visible = true, autoOpened = true)
        keyboardPanel.openPhoneImeDirectly()
    }

    private fun applyKeyboardBottomInset(effectiveBottomPx: Int) {
        if (!::keyboardPanel.isInitialized) return
        val clampedBottom = effectiveBottomPx.coerceAtLeast(0)
        val lp = keyboardPanel.layoutParams as? FrameLayout.LayoutParams
        if (lp != null && lp.bottomMargin != clampedBottom) {
            lp.bottomMargin = clampedBottom
            keyboardPanel.layoutParams = lp
        }
        val remainingNavBottomPad = (navBottomInsetPx - clampedBottom).coerceAtLeast(0)
        keyboardPanel.setImeCompactMode(imeBottomInsetPx > 0)
        keyboardPanel.updateSafeInsets(navSide, effectiveDeadZonePx.roundToInt(), remainingNavBottomPad)
        val rootHeight = if (::rootLayout.isInitialized) rootLayout.height else 0
        if (rootHeight > 0) {
            keyboardPanel.updateAvailableHeightForIme(rootHeight - clampedBottom)
        }
    }

    private fun updateIdleWarningBannerLayout() {
        if (!::idleWarningBanner.isInitialized || !::spec.isInitialized) return
        val lp = idleWarningBanner.layoutParams as? FrameLayout.LayoutParams ?: return
        val decision = RemoteAntiMisclickLayout.resolveEffectiveRailDock(spec.railDock, navSide)
        val targetTop = if (decision.dock == RemoteAntiMisclickLayout.EffectiveRailDock.TOP) {
            dpInt(84f)
        } else {
            dpInt(42f)
        }
        val baseSideMargin = dpInt(10f)
        val deadZoneSideMargin = effectiveDeadZonePx.roundToInt() + dpInt(8f)
        val targetLeft = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.LEFT) {
            maxOf(baseSideMargin, deadZoneSideMargin)
        } else {
            baseSideMargin
        }
        val targetRight = if (navSide == RemoteAntiMisclickLayout.SystemNavSide.RIGHT) {
            maxOf(baseSideMargin, deadZoneSideMargin)
        } else {
            baseSideMargin
        }
        if (lp.topMargin != targetTop || lp.leftMargin != targetLeft || lp.rightMargin != targetRight) {
            lp.topMargin = targetTop
            lp.leftMargin = targetLeft
            lp.rightMargin = targetRight
            idleWarningBanner.layoutParams = lp
        }
    }

    private fun clearDirectTapAnchor() {
        lastDirectClickStreamPoint = null
        if (::gestureLogic.isInitialized) {
            gestureLogic.clearLastTap()
        }
    }

    private fun applyQuickZoom(targetScale: Float) {
        stopEdgeAutoPan()
        clearDirectTapAnchor()
        surfaceView.animate().cancel()
        rubberBandActive = false
        viewportTransform = RemoteCoordinateMapper.applyQuickZoomPreset(
            prev = viewportTransform,
            targetScale = targetScale,
            viewWidth = stageWidthPx,
            viewHeight = stageHeightPx,
            streamWidth = streamWidth,
            streamHeight = streamHeight,
        )
        applySurfaceGeometry()
        updateZoomPillText()
    }

    private fun updateZoomPillText() {
        if (!::zoomPill.isInitialized) return
        val zoomed = viewportTransform.scale > 1.02f
        zoomPill.text = String.format(java.util.Locale.US, "%.1fx", viewportTransform.scale)
        zoomPill.setTextColor(if (zoomed) Color.parseColor("#7DD3FC") else Color.parseColor("#CBD5E1"))
        zoomPill.background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(14f)
            setColor(if (zoomed) Color.parseColor("#B30C4A6E") else Color.parseColor("#990F172A"))
            setStroke(
                dpInt(1f),
                if (zoomed) Color.parseColor("#8838BDF8") else Color.parseColor("#4494A3B8"),
            )
        }
    }

    private fun applySurfaceGeometry() {
        if (stageWidthPx <= 0f || stageHeightPx <= 0f) return
        // Re-clamp viewport transform on every layout or stream resolution transition to eliminate drift
        val prevTransform = viewportTransform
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
        val sizeChanged = lp.width != targetW || lp.height != targetH
        if (viewportTransform != prevTransform || sizeChanged) {
            clearDirectTapAnchor()
        }
        if (sizeChanged) {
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
        markUserActivity()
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
        markUserActivity()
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

    private fun setKeyboardPanelVisible(
        visible: Boolean,
        autoOpened: Boolean = false,
        manualClose: Boolean = false,
    ) {
        keyboardVisible = visible
        keyboardAutoOpened = if (visible) autoOpened else false
        if (visible) {
            if (!autoOpened) {
                userManuallyClosedImeWhileEditable = false
                clearManualCloseSuppressAnchor()
            }
            applyKeyboardBottomInset(keyboardBottomMarginPx)
            keyboardPanel.visibility = View.VISIBLE
            ViewCompat.requestApplyInsets(rootLayout)
        } else {
            if (manualClose) {
                userManuallyClosedImeWhileEditable = true
                manualCloseSuppressAnchorX = lastTapProbeX
                manualCloseSuppressAnchorY = lastTapProbeY
                manualCloseSuppressUntilMs = SystemClock.elapsedRealtime() + MANUAL_CLOSE_SUPPRESS_COOLDOWN_MS
            }
            keyboardPanel.visibility = View.GONE
            cancelPendingInputFocusProbe()
            keyboardPanel.releaseModifiersAndHideIme()
        }
    }

    private fun openQualityDrawer() {
        releaseActiveLeftDragIfNeeded()
        closeQualityDrawer()
        val drawer = RemoteQualityDrawer(
            context = this,
            initialSpec = spec,
            navSide = navSide,
            initialZoomScale = viewportTransform.scale,
            listener = object : RemoteQualityDrawer.Listener {
                override fun onApplyStreamRestart(nextSpec: RemoteSessionConfig.SessionLaunchSpec) {
                    markUserActivity()
                    val current = spec
                    spec = nextSpec.copy(
                        sessionId = current.sessionId,
                        ticket = current.ticket,
                        transport = current.transport,
                        bitrateKbps = RemoteSessionConfig.clampBitrateForTransport(nextSpec.bitrateKbps, current.transport),
                        relayHost = current.relayHost,
                        relayPort = current.relayPort,
                        relaySni = current.relaySni,
                        relayCertSha256 = current.relayCertSha256,
                        relayNodeId = current.relayNodeId,
                        privacySupported = current.privacySupported,
                        privacyActive = privacyActive,
                        privacyMode = privacyMode,
                        recommendedAppName = current.recommendedAppName,
                    )
                    gesturePrefs.saveFromSpec(spec)
                    streamWidth = spec.width
                    streamHeight = spec.height
                    closeQualityDrawer()
                    startOrRestartEngine()
                }

                override fun onTouchModeChanged(mode: RemoteSessionConfig.TouchControlMode) {
                    markUserActivity()
                    if (mode != RemoteSessionConfig.TouchControlMode.DIRECT) {
                        stopEdgeAutoPan()
                    }
                    spec = spec.copy(touchMode = mode)
                    clearDirectTapAnchor()
                    gesturePrefs.saveFromSpec(spec)
                }

                override fun onSingleFingerDragModeChanged(mode: RemoteSessionConfig.SingleFingerDragMode) {
                    markUserActivity()
                    spec = spec.copy(singleFingerDragMode = mode)
                    clearDirectTapAnchor()
                    gesturePrefs.saveFromSpec(spec)
                }

                override fun onDoubleTapDragModeChanged(mode: RemoteSessionConfig.DoubleTapDragMode) {
                    markUserActivity()
                    spec = spec.copy(doubleTapDragMode = mode)
                    clearDirectTapAnchor()
                    gesturePrefs.saveFromSpec(spec)
                }

                override fun onAutoKeyboardOnInputToggled(enabled: Boolean) {
                    markUserActivity()
                    spec = spec.copy(autoKeyboardOnInput = enabled)
                    userManuallyClosedImeWhileEditable = false
                    clearManualCloseSuppressAnchor()
                    if (!enabled) {
                        cancelPendingInputFocusProbe()
                    }
                    gesturePrefs.saveFromSpec(spec)
                }

                override fun onLongPressDragToggled(enabled: Boolean) {
                    markUserActivity()
                    spec = spec.copy(longPressDragEnabled = enabled)
                    if (!enabled) {
                        cancelPendingLongPress()
                    }
                    gesturePrefs.saveFromSpec(spec)
                }

                override fun onVirtualMouseToggled(enabled: Boolean) {
                    markUserActivity()
                    clearDirectTapAnchor()
                    if (!enabled) {
                        virtualMouseView.resetInteractionState()
                    }
                    spec = spec.copy(virtualMouseEnabled = enabled)
                    virtualMouseView.visibility = if (enabled && !spec.viewOnly) View.VISIBLE else View.GONE
                }

                override fun onVirtualMouseSizeChanged(size: RemoteSessionConfig.VirtualMouseSize) {
                    markUserActivity()
                    spec = spec.copy(virtualMouseSize = size)
                    virtualMouseView.applySizeScale(size)
                    gesturePrefs.saveFromSpec(spec)
                }

                override fun onAudioToggled(enabled: Boolean) {
                    markUserActivity()
                    spec = spec.copy(audioEnabled = enabled)
                    engine?.setAudioEnabled(enabled)
                }

                override fun onViewOnlyToggled(viewOnly: Boolean) {
                    markUserActivity()
                    if (viewOnly) {
                        releaseActiveLeftDragIfNeeded()
                        userManuallyClosedImeWhileEditable = false
                        clearManualCloseSuppressAnchor()
                        setKeyboardPanelVisible(false)
                    }
                    spec = spec.copy(viewOnly = viewOnly)
                    virtualMouseView.visibility = if (!viewOnly && spec.virtualMouseEnabled) View.VISIBLE else View.GONE
                }

                override fun onClipboardSyncToggled(enabled: Boolean) {
                    markUserActivity()
                    spec = spec.copy(clipboardAutoSync = enabled)
                }

                override fun onRailDockChanged(pref: RemoteAntiMisclickLayout.RailDockPreference) {
                    markUserActivity()
                    spec = spec.copy(railDock = pref)
                    antiMisclickRail.updatePlacement(pref, navSide, effectiveDeadZonePx)
                    updateIdleWarningBannerLayout()
                }

                override fun onIdleAutoDisconnectChanged(minutes: Int) {
                    val normalized = RemoteIdleGuard.normalizeIdleTimeoutMin(minutes)
                    spec = spec.copy(idleAutoDisconnectMin = normalized)
                    gesturePrefs.saveFromSpec(spec)
                    val nowMs = SystemClock.elapsedRealtime()
                    lastActivityMarkMs = nowMs
                    if (::idleGuard.isInitialized) {
                        idleGuard.updateIdleTimeoutMin(normalized, nowMs)
                        evaluateAndRescheduleIdleGuard()
                    }
                }

                override fun onQuickZoomSelected(scale: Float) {
                    markUserActivity()
                    applyQuickZoom(scale)
                }

                override fun onResetZoom() {
                    markUserActivity()
                    applyQuickZoom(1.0f)
                }

                override fun onPastePhoneClipboardNow() {
                    markUserActivity()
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

    private fun mergeConnectionFields(
        base: RemoteSessionConfig.SessionLaunchSpec,
        conn: RemoteSessionConfig.SessionLaunchSpec,
    ): RemoteSessionConfig.SessionLaunchSpec = base.copy(
        sessionId = conn.sessionId,
        ticket = conn.ticket,
        transport = conn.transport,
        bitrateKbps = conn.bitrateKbps,
        relayHost = conn.relayHost,
        relayPort = conn.relayPort,
        relaySni = conn.relaySni,
        relayCertSha256 = conn.relayCertSha256,
        relayNodeId = conn.relayNodeId,
        privacySupported = base.privacySupported || conn.privacySupported,
        privacyActive = conn.privacyActive,
        privacyMode = if (conn.privacyActive) conn.privacyMode else RemoteSessionConfig.PrivacyMode.NONE,
        recommendedAppName = conn.recommendedAppName,
    )

    private fun releaseSupersededSessionIfNeeded(oldSid: String, newSid: String) {
        val cleanOld = oldSid.trim()
        val cleanNew = newSid.trim()
        if (cleanOld.isNotEmpty() && cleanOld != cleanNew) {
            clipboardBridge.trackSessionId(cleanOld)
            submitBgSafe { clipboardBridge.stopSessionQuietly(cleanOld, immediate = false) }
        }
    }

    private fun applyConnectionSpecUpdateOnMain(
        gen: Long,
        connSpec: RemoteSessionConfig.SessionLaunchSpec,
        alreadyReleasedOldSid: String = "",
        onApplied: (() -> Unit)? = null,
    ) {
        val updateTask = Runnable {
            if (gen != sessionGeneration.get() || released.get()) return@Runnable
            val prevSid = spec.sessionId
            val merged = mergeConnectionFields(spec, connSpec)
            spec = merged
            if (!privacyToggling) {
                privacyActive = merged.privacyActive
                privacyMode = if (merged.privacyActive) merged.privacyMode else RemoteSessionConfig.PrivacyMode.NONE
                if (::antiMisclickRail.isInitialized) {
                    antiMisclickRail.setPrivacyState(privacyActive, toggling = false)
                }
                refreshStatusPillPrivacyBadge()
            }
            if (prevSid != alreadyReleasedOldSid) {
                releaseSupersededSessionIfNeeded(prevSid, merged.sessionId)
            }
            onApplied?.invoke()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            updateTask.run()
        } else {
            mainHandler.post(updateTask)
        }
    }

    /**
     * Strictly serialized session restart on sessionLifecycleExecutor:
     * guarantees previous MediaCodec/Surface/MoonBridge instance is 100% stopped before launching next.
     */
    private fun startOrRestartEngine() {
        closeActiveLanProbeSocket()
        if (!surfaceReady || released.get()) return
        val surface = surfaceView.holder.surface
        if (surface == null || !surface.isValid) return
        val gen = sessionGeneration.incrementAndGet()
        if (privacyToggling) {
            privacyRequestSeq.incrementAndGet()
            privacyToggling = false
            pendingPrivacyTargetEnabled = null
            if (::antiMisclickRail.isInitialized) {
                antiMisclickRail.setPrivacyState(privacyActive, toggling = false)
            }
        }
        val launchSpec = spec
        lastSteadyStatusBase = null
        stopRemoteHeartbeatLoop()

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

            var effectiveLaunchSpec = launchSpec
            var didFastLanFallback = false
            if (effectiveLaunchSpec.transport == RemoteSessionConfig.TransportKind.LAN) {
                val lanReachable = probeLanHttpReachable(
                    host = effectiveLaunchSpec.hostAddress,
                    port = effectiveLaunchSpec.httpPort,
                    timeoutMs = LAN_FAST_PROBE_TIMEOUT_MS,
                )
                if (released.get() || gen != sessionGeneration.get() || !surface.isValid) return@submitLifecycleSafe
                if (!lanReachable && lanAutoFallbackAttempted.compareAndSet(false, true)) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "RemoteActivity",
                        "LAN ${LAN_FAST_PROBE_TIMEOUT_MS}ms probe to ${effectiveLaunchSpec.hostAddress}:${effectiveLaunchSpec.httpPort} failed, switching immediately to TCP 443 relay"
                    )
                    mainHandler.post {
                        if (gen == sessionGeneration.get() && !released.get()) {
                            statusPill.text = "局域网直连受阻，秒切云阵列 443 加密通道..."
                            topHudRow.alpha = 0.96f
                        }
                    }
                    val fallbackReq = effectiveLaunchSpec.copy(
                        transport = RemoteSessionConfig.TransportKind.RELAY_443,
                        bitrateKbps = RemoteSessionConfig.clampBitrateForTransport(
                            effectiveLaunchSpec.bitrateKbps,
                            RemoteSessionConfig.TransportKind.RELAY_443,
                        ),
                    )
                    val relaySpec = clipboardBridge.prepareFreshRelaySession(fallbackReq)
                    if (released.get() || gen != sessionGeneration.get() || !surface.isValid) {
                        if (relaySpec == null) {
                            lanAutoFallbackAttempted.set(false)
                        } else if (relaySpec.sessionId.isNotBlank() && relaySpec.sessionId != effectiveLaunchSpec.sessionId) {
                            submitBgSafe { clipboardBridge.stopSessionQuietly(relaySpec.sessionId, immediate = false) }
                        }
                        return@submitLifecycleSafe
                    }
                    if (relaySpec != null) {
                        val prevLanSid = effectiveLaunchSpec.sessionId
                        releaseSupersededSessionIfNeeded(prevLanSid, relaySpec.sessionId)
                        effectiveLaunchSpec = mergeConnectionFields(spec, relaySpec)
                        applyConnectionSpecUpdateOnMain(
                            gen = gen,
                            connSpec = relaySpec,
                            alreadyReleasedOldSid = prevLanSid,
                        )
                        didFastLanFallback = true
                    } else {
                        lanAutoFallbackAttempted.set(false)
                        val hint = "局域网直连受阻且云阵列 443 通道暂不可用（请放行电脑 ${effectiveLaunchSpec.httpPort} 局域网防火墙，或确认中继在线）"
                        CatLinkDiagLogger.log("ERROR", "RemoteActivity", "LAN fast fallback prepareFreshRelaySession failed")
                        mainHandler.post {
                            if (gen == sessionGeneration.get() && !released.get()) {
                                statusPill.text = hint
                                topHudRow.alpha = 1.0f
                                showShortToast(hint)
                            }
                        }
                        return@submitLifecycleSafe
                    }
                }
            }

            if (!didFastLanFallback && effectiveLaunchSpec.transport != RemoteSessionConfig.TransportKind.LAN) {
                mainHandler.post {
                    if (gen == sessionGeneration.get() && !released.get()) {
                        statusPill.text = "正在建立云阵列 443 加密隧道..."
                        topHudRow.alpha = 0.96f
                    }
                }
            }

            val resolved = try {
                tunnelProxy.resolveOrStart(effectiveLaunchSpec) { oldSpec ->
                    clipboardBridge.prepareFreshRelaySession(oldSpec)
                }
            } catch (t: Throwable) {
                val msg = t.message?.takeIf { it.isNotBlank() } ?: "云阵列 443 远控隧道建立失败"
                CatLinkDiagLogger.log("ERROR", "RemoteTunnel", "resolveOrStart failed: $msg")
                mainHandler.post {
                    if (gen == sessionGeneration.get() && !released.get()) {
                        statusPill.text = msg
                        topHudRow.alpha = 1.0f
                        showShortToast(msg)
                    }
                }
                return@submitLifecycleSafe
            }
            if (released.get() || gen != sessionGeneration.get() || !surface.isValid) {
                if (released.get()) {
                    tunnelProxy.close()
                } else if (resolved.effectiveSpec.sessionId.isNotBlank() &&
                    resolved.effectiveSpec.sessionId != effectiveLaunchSpec.sessionId
                ) {
                    submitBgSafe { clipboardBridge.stopSessionQuietly(resolved.effectiveSpec.sessionId, immediate = false) }
                }
                return@submitLifecycleSafe
            }
            // Merge refreshed relay ticket/node/sessionId back into spec on main thread without
            // clobbering concurrent user settings edits, and release any superseded old session ID.
            val prevLaunchSid = effectiveLaunchSpec.sessionId
            releaseSupersededSessionIfNeeded(prevLaunchSid, resolved.effectiveSpec.sessionId)
            val engineLaunchSpec = mergeConnectionFields(spec, resolved.effectiveSpec)
            applyConnectionSpecUpdateOnMain(
                gen = gen,
                connSpec = resolved.effectiveSpec,
                alreadyReleasedOldSid = prevLaunchSid,
            )

            val newEngine = RemoteMoonlightEngine(
                appContext = applicationContext,
                cryptoProvider = cryptoProvider,
                clipboardBridge = clipboardBridge,
                callbacks = object : RemoteMoonlightEngine.EngineCallbacks {
                    override fun onStatusChanged(stageText: String, isConnected: Boolean) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            lastSteadyStatusBase = if (isConnected) stageText else null
                            statusPill.text = if (isConnected) {
                                formatStatusPillWithPrivacy(stageText)
                            } else {
                                stageText
                            }
                            topHudRow.alpha = if (isConnected) 0.72f else 0.96f
                            if (isConnected) {
                                startRemoteHeartbeatLoop()
                                if (isActivityInForeground) {
                                    mainHandler.removeCallbacks(clipboardPollRunnable)
                                    mainHandler.postDelayed(clipboardPollRunnable, 8000L)
                                }
                            } else {
                                stopRemoteHeartbeatLoop()
                                mainHandler.removeCallbacks(clipboardPollRunnable)
                            }
                        }
                    }

                    override fun onStreamSizeReady(width: Int, height: Int) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            if (width > 0 && height > 0) {
                                if (width != streamWidth || height != streamHeight) {
                                    stopEdgeAutoPan()
                                    clearDirectTapAnchor()
                                }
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
                            val base = "${resolved.effectiveTransport.label} · ${fps}fps · 延迟 $rttStr"
                            lastSteadyStatusBase = base
                            statusPill.text = formatStatusPillWithPrivacy(base)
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
                                lastSteadyStatusBase = null
                                statusPill.text = "局域网直连受阻，正在自动切换 443 加密通道..."
                                topHudRow.alpha = 1.0f
                                showShortToast("局域网端口受阻，正在自动切换云阵列 443 通道...")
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
                                if (relaySpec == null) {
                                    lanAutoFallbackAttempted.set(false)
                                }
                                mainHandler.post {
                                    if (gen != sessionGeneration.get() || released.get()) {
                                        if (relaySpec != null &&
                                            relaySpec.sessionId.isNotBlank() &&
                                            relaySpec.sessionId != resolved.effectiveSpec.sessionId
                                        ) {
                                            submitBgSafe { clipboardBridge.stopSessionQuietly(relaySpec.sessionId, immediate = false) }
                                        }
                                        return@post
                                    }
                                    if (relaySpec != null) {
                                        applyConnectionSpecUpdateOnMain(gen = gen, connSpec = relaySpec) {
                                            startOrRestartEngine()
                                        }
                                    } else {
                                        fatalErrorOccurred = true
                                        val hint = "$message（请放行电脑 47989 局域网防火墙，或确认云阵列 443 中继在线）"
                                        lastSteadyStatusBase = null
                                        statusPill.text = hint
                                        topHudRow.alpha = 1.0f
                                        showShortToast(hint)
                                    }
                                }
                            }
                            return
                        }
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            if (fatal) {
                                fatalErrorOccurred = true
                                stopRemoteHeartbeatLoop()
                            }
                            lastSteadyStatusBase = null
                            statusPill.text = message
                            topHudRow.alpha = 1.0f
                            showShortToast(message)
                        }
                    }

                    override fun onSessionTerminated(errorCode: Int) {
                        mainHandler.post {
                            if (gen != sessionGeneration.get() || released.get()) return@post
                            stopRemoteHeartbeatLoop()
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
                spec = engineLaunchSpec,
                endpointHost = resolved.host,
                endpointHttpPort = resolved.httpPort,
                endpointHttpsPort = resolved.httpsPort,
                surface = surface,
            )
            mainHandler.post {
                if (gen == sessionGeneration.get() && !released.get() && isActivityInForeground) {
                    mainHandler.removeCallbacks(clipboardPollRunnable)
                    mainHandler.postDelayed(clipboardPollRunnable, 8000L)
                }
            }
        }
    }

    private fun stopEngineSerializedForSurfaceLoss() {
        stopEdgeAutoPan()
        sessionGeneration.incrementAndGet()
        if (privacyToggling) {
            privacyRequestSeq.incrementAndGet()
            privacyToggling = false
            pendingPrivacyTargetEnabled = null
            if (::antiMisclickRail.isInitialized) {
                antiMisclickRail.setPrivacyState(privacyActive, toggling = false)
            }
        }
        stopRemoteHeartbeatLoop()
        closeActiveLanProbeSocket()
        submitLifecycleSafe {
            val prev = engine
            engine = null
            try {
                prev?.stopAndRelease()
            } catch (_: Throwable) {
            }
        }
    }

    private fun probeLanHttpReachable(host: String, port: Int, timeoutMs: Int): Boolean {
        val cleanHost = host.trim()
        if (cleanHost.isEmpty() || port !in 1..65535) return false
        val probeSocket = Socket()
        activeLanProbeSocket = probeSocket
        return try {
            probeSocket.connect(InetSocketAddress(cleanHost, port), timeoutMs)
            true
        } catch (_: Throwable) {
            false
        } finally {
            if (activeLanProbeSocket === probeSocket) {
                activeLanProbeSocket = null
            }
            try {
                probeSocket.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun closeActiveLanProbeSocket() {
        val sock = activeLanProbeSocket
        activeLanProbeSocket = null
        if (sock != null) {
            try {
                sock.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun markUserActivity(forceImmediate: Boolean = false) {
        if (released.get() || isFinishing || isDestroyed || !::idleGuard.isInitialized) return
        val nowMs = SystemClock.elapsedRealtime()
        val mustImmediate = forceImmediate || idleGuard.isWarningActive()
        if (!mustImmediate && nowMs - lastActivityMarkMs < USER_ACTIVITY_THROTTLE_MS) {
            return
        }
        lastActivityMarkMs = nowMs
        idleGuard.recordUserActivity(nowMs)
        evaluateAndRescheduleIdleGuard()
    }

    private fun evaluateAndRescheduleIdleGuard() {
        if (released.get() || isFinishing || isDestroyed || !::idleGuard.isInitialized) return
        mainHandler.removeCallbacks(idleGuardTickRunnable)
        val snap = idleGuard.evaluate(SystemClock.elapsedRealtime())
        val nextDelay = snap.nextCheckDelayMs
        if (!snap.timedOut && nextDelay != null && nextDelay > 0L) {
            mainHandler.postDelayed(idleGuardTickRunnable, nextDelay)
        }
    }

    private fun startRemoteHeartbeatLoop() {
        if (released.get() || isFinishing || isDestroyed || !isActivityInForeground) return
        if (engine?.isConnected() != true) return
        if (heartbeatLoopRunning) return
        heartbeatLoopRunning = true
        mainHandler.removeCallbacks(remoteHeartbeatRunnable)
        mainHandler.postDelayed(remoteHeartbeatRunnable, REMOTE_HEARTBEAT_INTERVAL_MS)
    }

    private fun stopRemoteHeartbeatLoop() {
        heartbeatLoopRunning = false
        mainHandler.removeCallbacks(remoteHeartbeatRunnable)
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

    private var lastRemoteBackPressAtMs: Long = 0L
    @Volatile
    private var fatalErrorOccurred: Boolean = false
    private var activeToast: Toast? = null

    private fun setupBackHandler() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    qualityDrawer != null -> {
                        lastRemoteBackPressAtMs = 0L
                        closeQualityDrawer()
                    }
                    keyboardVisible -> {
                        lastRemoteBackPressAtMs = 0L
                        setKeyboardPanelVisible(false, manualClose = true)
                    }
                    selectionBubble != null -> {
                        lastRemoteBackPressAtMs = 0L
                        dismissSelectionBubble()
                    }
                    ::antiMisclickRail.isInitialized && antiMisclickRail.isExpanded() -> {
                        lastRemoteBackPressAtMs = 0L
                        antiMisclickRail.setExpanded(false)
                    }
                    fatalErrorOccurred && engine?.isConnected() != true -> {
                        lastRemoteBackPressAtMs = 0L
                        disconnectAndFinish(releaseGpuImmediately = false)
                    }
                    else -> {
                        val nowMs = SystemClock.elapsedRealtime()
                        if (lastRemoteBackPressAtMs > 0L && nowMs - lastRemoteBackPressAtMs <= REMOTE_BACK_EXIT_CONFIRM_WINDOW_MS) {
                            lastRemoteBackPressAtMs = 0L
                            disconnectAndFinish(releaseGpuImmediately = false)
                        } else {
                            lastRemoteBackPressAtMs = nowMs
                            showShortToast("再按一次返回退出远程桌面")
                        }
                    }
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
        isActivityInForeground = false
        stopRemoteHeartbeatLoop()
        closeActiveLanProbeSocket()
        RelayPushService.unregisterRealtimeListener(realtimeEventListener)
        releaseActiveLeftDragIfNeeded()
        cancelPendingInputFocusProbe()
        mainHandler.removeCallbacksAndMessages(null)
        if (::keyboardPanel.isInitialized) {
            keyboardPanel.releaseModifiersAndHideIme()
        }

        val activeEngine = engine
        engine = null
        val sid = if (::spec.isInitialized) spec.sessionId else ""

        Thread({
            // 1. Close tunnel FIRST so any in-flight handshake unblocks and loopback ports free immediately
            try {
                tunnelProxy.close()
            } catch (_: Throwable) {
            }
            // 2. Notify PC host BEFORE MoonBridge.stopConnection (which can block 1~2s)
            if (::clipboardBridge.isInitialized) {
                try {
                    clipboardBridge.notifyAllSessionsStopped(sid, immediate = releaseGpuImmediately)
                } catch (_: Throwable) {
                }
            }
            // 3. Stop and release native Moonlight/MediaCodec resources
            try {
                activeEngine?.stopAndRelease()
            } catch (_: Throwable) {
            }
            // 4. Finally shut down OkHttp dispatcher & connection pool
            if (::clipboardBridge.isInitialized) {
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

    override fun onUserInteraction() {
        super.onUserInteraction()
        markUserActivity()
    }

    override fun onStart() {
        super.onStart()
        if (released.get() || isFinishing || isDestroyed) return
        if (::idleGuard.isInitialized) {
            val nowMs = SystemClock.elapsedRealtime()
            val eval = idleGuard.evaluate(nowMs)
            if (eval.timedOut) {
                showShortToast("后台超时已自动断开并释放电脑，请重新进入桌面")
                disconnectAndFinish(releaseGpuImmediately = true)
                return
            }
            isActivityInForeground = true
            lastActivityMarkMs = nowMs
            idleGuard.onReturnForeground(nowMs)
            evaluateAndRescheduleIdleGuard()
        } else {
            isActivityInForeground = true
        }
        if (!released.get() && engine?.isConnected() == true) {
            startRemoteHeartbeatLoop()
            mainHandler.removeCallbacks(clipboardPollRunnable)
            mainHandler.postDelayed(clipboardPollRunnable, 8000L)
        }
    }

    override fun onResume() {
        super.onResume()
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.hide(WindowInsetsCompat.Type.systemBars())
    }

    override fun onPause() {
        stopEdgeAutoPan()
        releaseActiveLeftDragIfNeeded()
        super.onPause()
    }

    override fun onStop() {
        stopEdgeAutoPan()
        isActivityInForeground = false
        stopRemoteHeartbeatLoop()
        mainHandler.removeCallbacks(clipboardPollRunnable)
        if (!released.get() && !isFinishing && ::idleGuard.isInitialized) {
            idleGuard.onEnterBackground(SystemClock.elapsedRealtime())
            evaluateAndRescheduleIdleGuard()
        }
        super.onStop()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus && !released.get()) {
            releaseActiveLeftDragIfNeeded()
        }
        if (hasFocus && !released.get() && ::spec.isInitialized && spec.clipboardAutoSync && engine?.isConnected() == true) {
            submitBgSafe { clipboardBridge.pushPhoneClipboardToPc() }
        }
    }

    override fun onDestroy() {
        stopEdgeAutoPan()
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

    private fun handleTogglePrivacy() {
        if (privacyToggling) return
        val activeDeviceId = spec.deviceId
        if (!RemoteClipboardBridge.isValidTargetHostId(activeDeviceId)) {
            showShortToast("当前设备暂不支持切换隐私黑屏")
            return
        }
        val targetEnabled = !privacyActive
        val targetMode = if (targetEnabled) {
            RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN.wireValue
        } else {
            RemoteSessionConfig.PrivacyMode.NONE.wireValue
        }
        val reqGen = sessionGeneration.get()
        val reqSeq = privacyRequestSeq.incrementAndGet()
        privacyToggling = true
        pendingPrivacyTargetEnabled = targetEnabled
        antiMisclickRail.setPrivacyState(privacyActive, toggling = true)
        clipboardBridge.toggleRemotePrivacy(
            deviceId = activeDeviceId,
            enabled = targetEnabled,
            mode = targetMode,
        ) { result ->
            mainHandler.post {
                if (released.get() || isFinishing || isDestroyed) return@post
                if (reqSeq != privacyRequestSeq.get() ||
                    reqGen != sessionGeneration.get() ||
                    !spec.deviceId.equals(activeDeviceId, ignoreCase = true)
                ) {
                    return@post
                }
                privacyToggling = false
                pendingPrivacyTargetEnabled = null
                if (result.ok) {
                    privacyActive = result.privacyActive
                    privacyMode = if (result.privacyActive) {
                        result.privacyMode
                    } else {
                        RemoteSessionConfig.PrivacyMode.NONE
                    }
                    spec = spec.copy(
                        privacySupported = result.supported || spec.privacySupported,
                        privacyActive = privacyActive,
                        privacyMode = privacyMode,
                    )
                    antiMisclickRail.setPrivacyState(privacyActive, toggling = false)
                    refreshStatusPillPrivacyBadge()
                    val formattedWarn = RemoteClipboardBridge.formatPrivacyWarning(
                        result.warning ?: if (targetEnabled && !privacyActive) result.reason else null,
                    )
                    val toastMsg = when {
                        privacyActive && privacyMode == RemoteSessionConfig.PrivacyMode.CAPTURE_EXEMPT_CURTAIN ->
                            "已开启纯黑幕布（不遮开始菜单/UAC）"
                        privacyActive && privacyMode == RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE ->
                            "已开启硬件真熄屏"
                        privacyActive ->
                            "已开启隐私黑屏"
                        targetEnabled && !privacyActive ->
                            "未能开启隐私黑屏"
                        else ->
                            "已关闭隐私黑屏"
                    }
                    if (!formattedWarn.isNullOrBlank()) {
                        CatLinkDiagLogger.log("WARN", "RemotePrivacy", "Toggle warning: $formattedWarn")
                        showLongToast("$toastMsg · $formattedWarn")
                    } else if (targetEnabled && !privacyActive) {
                        CatLinkDiagLogger.log("WARN", "RemotePrivacy", "Toggle enable returned privacyActive=false")
                        showLongToast(toastMsg)
                    } else {
                        showShortToast(toastMsg)
                    }
                } else {
                    if (!result.supported) {
                        spec = spec.copy(privacySupported = false)
                    }
                    antiMisclickRail.setPrivacyState(privacyActive, toggling = false)
                    val rawErr = result.errorMessage?.takeIf { it.isNotBlank() }
                    val errMsg = RemoteClipboardBridge.formatPrivacyWarning(rawErr)
                        ?: if (!result.supported) {
                            "目标电脑底座尚未升级至支持隐私黑屏的版本"
                        } else {
                            "切换隐私黑屏失败，请稍后重试"
                        }
                    showShortToast(errMsg)
                }
            }
        }
    }

    private fun formatStatusPillWithPrivacy(baseText: String): String =
        if (privacyActive) "$baseText · 黑屏中" else baseText

    private fun refreshStatusPillPrivacyBadge() {
        if (!::statusPill.isInitialized) return
        val steady = lastSteadyStatusBase ?: return
        if (engine?.isConnected() == true) {
            statusPill.text = formatStatusPillWithPrivacy(steady)
        }
    }

    private fun showShortToast(msg: String) {
        activeToast?.cancel()
        activeToast = Toast.makeText(applicationContext, msg, Toast.LENGTH_SHORT).also { it.show() }
    }

    private fun showLongToast(msg: String) {
        activeToast?.cancel()
        activeToast = Toast.makeText(applicationContext, msg, Toast.LENGTH_LONG).also { it.show() }
    }

    companion object {
        const val EXTRA_LAUNCH_SPEC_JSON = "catlink.remote.launch_spec_json"
        private const val LAN_FAST_PROBE_TIMEOUT_MS = 450
        private const val REMOTE_HEARTBEAT_INTERVAL_MS = 45_000L
        private const val USER_ACTIVITY_THROTTLE_MS = 500L
        private const val MANUAL_CLOSE_SUPPRESS_RADIUS_DP = 72f
        private const val MANUAL_CLOSE_SUPPRESS_COOLDOWN_MS = 4_000L
        private const val REMOTE_BACK_EXIT_CONFIRM_WINDOW_MS = 2_000L

        fun createLaunchIntent(context: Context, specJson: String): Intent =
            Intent(context, RemoteSessionActivity::class.java).apply {
                putExtra(EXTRA_LAUNCH_SPEC_JSON, specJson)
            }
    }
}
