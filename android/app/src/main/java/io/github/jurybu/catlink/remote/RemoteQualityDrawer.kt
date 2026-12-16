package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Unthrottled remote quality, display, control, gesture habits, and anti-misclick rail settings drawer.
 * Zero VIP paywalls: unlocks 30/60/90/120/144fps and 8M/14M/30M/custom up to 80M.
 */
@SuppressLint("ViewConstructor")
class RemoteQualityDrawer(
    context: Context,
    private val initialSpec: RemoteSessionConfig.SessionLaunchSpec,
    private val navSide: RemoteAntiMisclickLayout.SystemNavSide,
    private val listener: Listener,
    initialZoomScale: Float = 1.0f,
) : ScrollView(context) {

    interface Listener {
        fun onApplyStreamRestart(nextSpec: RemoteSessionConfig.SessionLaunchSpec)
        fun onTouchModeChanged(mode: RemoteSessionConfig.TouchControlMode)
        fun onSingleFingerDragModeChanged(mode: RemoteSessionConfig.SingleFingerDragMode)
        fun onDoubleTapDragModeChanged(mode: RemoteSessionConfig.DoubleTapDragMode)
        fun onAutoKeyboardOnInputToggled(enabled: Boolean)
        fun onLongPressDragToggled(enabled: Boolean)
        fun onVirtualMouseToggled(enabled: Boolean)
        fun onVirtualMouseSizeChanged(size: RemoteSessionConfig.VirtualMouseSize)
        fun onAudioToggled(enabled: Boolean)
        fun onViewOnlyToggled(viewOnly: Boolean)
        fun onClipboardSyncToggled(enabled: Boolean)
        fun onRailDockChanged(pref: RemoteAntiMisclickLayout.RailDockPreference)
        fun onIdleAutoDisconnectChanged(minutes: Int)
        fun onQuickZoomSelected(scale: Float)
        fun onResetZoom()
        fun onPastePhoneClipboardNow()
        fun onDisconnect(releaseGpuImmediately: Boolean)
        fun onCloseDrawer()
    }

    private val density = resources.displayMetrics.density
    private fun dp(v: Float): Float = v * density
    private fun dpInt(v: Float): Int = (v * density).roundToInt()

    private var workingSpec: RemoteSessionConfig.SessionLaunchSpec = initialSpec
    private var currentZoomScale: Float = initialZoomScale
    private var currentFpsStat = 0
    private var currentDecodeMs = 0.0
    private var currentRttMs = -1

    private val contentRoot = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dpInt(14f), dpInt(12f), dpInt(14f), dpInt(16f))
    }

    private val telemetryText: TextView
    private val bitrateValueText: TextView
    private val navConflictBanner: TextView

    private val fpsButtons = mutableMapOf<Int, TextView>()
    private val displayButtons = mutableMapOf<RemoteSessionConfig.DisplayMode, TextView>()
    private val singleDragButtons = mutableMapOf<RemoteSessionConfig.SingleFingerDragMode, TextView>()
    private val virtualMouseSizeButtons = mutableMapOf<RemoteSessionConfig.VirtualMouseSize, TextView>()
    private val zoomPresetButtons = mutableMapOf<Float, TextView>()
    private val dockButtons = mutableMapOf<RemoteAntiMisclickLayout.RailDockPreference, TextView>()
    private val idleTimeoutButtons = mutableMapOf<Int, TextView>()
    private val touchDirectBtn: TextView
    private val touchTrackpadBtn: TextView
    private val doubleTapDragToggleBtn: TextView
    private val autoKeyboardToggleBtn: TextView
    private val longPressDragToggleBtn: TextView
    private val vMouseToggleBtn: TextView
    private val audioToggleBtn: TextView
    private val viewOnlyToggleBtn: TextView
    private val clipToggleBtn: TextView

    init {
        background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(20f)
            setColor(Color.parseColor("#EB0F172A"))
            setStroke(dpInt(1.2f), Color.parseColor("#5594A3B8"))
        }
        elevation = dp(16f)
        isClickable = true
        isFocusable = true

        // Header
        val header = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dpInt(8f))
        }
        val title = TextView(context).apply {
            text = "${initialSpec.deviceName} · 远控操控与画质"
            textSize = 14.5f
            setTextColor(Color.WHITE)
        }
        val closeBtn = TextView(context).apply {
            text = "关闭"
            textSize = 12f
            setTextColor(Color.parseColor("#CBD5E1"))
            background = chipBg(Color.parseColor("#44475569"))
            setPadding(dpInt(10f), dpInt(5f), dpInt(10f), dpInt(5f))
            setOnClickListener { listener.onCloseDrawer() }
        }
        header.addView(title, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        header.addView(closeBtn)
        contentRoot.addView(header)

        // Telemetry banner
        telemetryText = TextView(context).apply {
            textSize = 11.5f
            setTextColor(Color.parseColor("#7DD3FC"))
            background = chipBg(Color.parseColor("#2938BDF8"))
            setPadding(dpInt(10f), dpInt(7f), dpInt(10f), dpInt(7f))
        }
        contentRoot.addView(telemetryText, lpBottom(10f))

        // Section 1: FPS (30/60/90/120/144)
        contentRoot.addView(sectionLabel("目标帧率（全免费无限制，切换后即时重连生效）"))
        val fpsRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        for (fps in RemoteSessionConfig.ALLOWED_FPS) {
            val btn = TextView(context).apply {
                text = "${fps}Hz"
                textSize = 11.5f
                gravity = Gravity.CENTER
                setPadding(dpInt(4f), dpInt(7f), dpInt(4f), dpInt(7f))
                setOnClickListener {
                    workingSpec = workingSpec.copy(fps = fps)
                    refreshUi()
                    listener.onApplyStreamRestart(workingSpec)
                }
            }
            fpsButtons[fps] = btn
            fpsRow.addView(btn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dpInt(4f)
            })
        }
        contentRoot.addView(fpsRow, lpBottom(10f))

        // Section 2: Bitrate slider & quick presets
        bitrateValueText = TextView(context).apply {
            textSize = 11.5f
            setTextColor(Color.parseColor("#CBD5E1"))
        }
        contentRoot.addView(bitrateValueText, lpBottom(4f))

        val maxKbps = when (workingSpec.transport) {
            RemoteSessionConfig.TransportKind.LAN -> RemoteSessionConfig.MAX_LAN_BITRATE_KBPS
            RemoteSessionConfig.TransportKind.P2P -> RemoteSessionConfig.MAX_P2P_BITRATE_KBPS
            RemoteSessionConfig.TransportKind.RELAY_443 -> RemoteSessionConfig.MAX_RELAY_443_BITRATE_KBPS
        }
        val seekBar = SeekBar(context).apply {
            max = (maxKbps - 2000) / 1000
            progress = ((workingSpec.effectiveBitrateKbps() - 2000) / 1000).coerceIn(0, max)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                    if (fromUser) {
                        val kbps = (progress + 2) * 1000
                        workingSpec = workingSpec.copy(bitrateKbps = kbps)
                        refreshTelemetryAndBitrateText()
                    }
                }
                override fun onStartTrackingTouch(sb: SeekBar?) {}
                override fun onStopTrackingTouch(sb: SeekBar?) {
                    listener.onApplyStreamRestart(workingSpec)
                }
            })
        }
        contentRoot.addView(seekBar, lpBottom(6f))

        // Quick bitrate preset chips (dynamically reflect transport cap so 5G never misleads)
        val presetRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(8_000 to "高清", 14_000 to "超清", 30_000 to "原画").forEach { (kbps, name) ->
            val capped = RemoteSessionConfig.clampBitrateForTransport(kbps, workingSpec.transport)
            val label = "$name ${capped / 1000}M"
            val chip = TextView(context).apply {
                text = label
                textSize = 11f
                gravity = Gravity.CENTER
                setTextColor(Color.WHITE)
                background = chipBg(Color.parseColor("#44334155"))
                setPadding(dpInt(6f), dpInt(5f), dpInt(6f), dpInt(5f))
                setOnClickListener {
                    workingSpec = workingSpec.copy(bitrateKbps = capped)
                    seekBar.progress = ((capped - 2000) / 1000).coerceIn(0, seekBar.max)
                    refreshUi()
                    listener.onApplyStreamRestart(workingSpec)
                }
            }
            presetRow.addView(chip, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dpInt(5f)
            })
        }
        contentRoot.addView(presetRow, lpBottom(10f))

        // Section 3: Display Mode (Primary vs 20:9 Virtual Display [+ Custom when launched with custom])
        contentRoot.addView(sectionLabel("画面比例模式"))
        val dispRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        val modeItems = mutableListOf(
            RemoteSessionConfig.DisplayMode.PRIMARY to "跟随电脑主屏",
            RemoteSessionConfig.DisplayMode.VIRTUAL_20_9 to "20:9 无黑边虚拟屏",
        )
        if (initialSpec.displayMode == RemoteSessionConfig.DisplayMode.VIRTUAL_CUSTOM) {
            modeItems += RemoteSessionConfig.DisplayMode.VIRTUAL_CUSTOM to "自定义 ${initialSpec.width}×${initialSpec.height}"
        }
        modeItems.forEach { (mode, label) ->
            val btn = TextView(context).apply {
                text = label
                textSize = 11.5f
                gravity = Gravity.CENTER
                setPadding(dpInt(8f), dpInt(7f), dpInt(8f), dpInt(7f))
                setOnClickListener {
                    workingSpec = when (mode) {
                        RemoteSessionConfig.DisplayMode.VIRTUAL_20_9 ->
                            workingSpec.copy(displayMode = mode, width = 2480, height = 1116)
                        RemoteSessionConfig.DisplayMode.VIRTUAL_CUSTOM ->
                            workingSpec.copy(displayMode = mode, width = initialSpec.width, height = initialSpec.height)
                        RemoteSessionConfig.DisplayMode.PRIMARY ->
                            workingSpec.copy(
                                displayMode = mode,
                                width = initialSpec.primaryWidth,
                                height = initialSpec.primaryHeight,
                            )
                    }
                    refreshUi()
                    listener.onApplyStreamRestart(workingSpec)
                }
            }
            displayButtons[mode] = btn
            dispRow.addView(btn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dpInt(6f)
            })
        }
        contentRoot.addView(dispRow, lpBottom(10f))

        // Section 4: Touch & Gesture Habits (applied immediately without reconnecting)
        contentRoot.addView(sectionLabel("交互与手势习惯（即时生效并自动记忆）"))
        val touchRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        touchDirectBtn = TextView(context).apply {
            text = "屏幕直触（0误差）"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setPadding(dpInt(6f), dpInt(7f), dpInt(6f), dpInt(7f))
            setOnClickListener {
                workingSpec = workingSpec.copy(touchMode = RemoteSessionConfig.TouchControlMode.DIRECT)
                refreshUi()
                listener.onTouchModeChanged(RemoteSessionConfig.TouchControlMode.DIRECT)
            }
        }
        touchTrackpadBtn = TextView(context).apply {
            text = "触控板指针"
            textSize = 11.5f
            gravity = Gravity.CENTER
            setPadding(dpInt(6f), dpInt(7f), dpInt(6f), dpInt(7f))
            setOnClickListener {
                workingSpec = workingSpec.copy(touchMode = RemoteSessionConfig.TouchControlMode.TRACKPAD)
                refreshUi()
                listener.onTouchModeChanged(RemoteSessionConfig.TouchControlMode.TRACKPAD)
            }
        }
        touchRow.addView(touchDirectBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpInt(6f) })
        touchRow.addView(touchTrackpadBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        contentRoot.addView(touchRow, lpBottom(6f))

        // Single-finger drag behavior (3-way selector)
        contentRoot.addView(sectionLabel("单指拖动行为"))
        val singleDragRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(
            RemoteSessionConfig.SingleFingerDragMode.PAN_SCREEN to "平移屏幕",
            RemoteSessionConfig.SingleFingerDragMode.MOVE_CURSOR to "移动光标",
            RemoteSessionConfig.SingleFingerDragMode.LEFT_DRAG to "左键拖动",
        ).forEachIndexed { idx, (mode, label) ->
            val btn = TextView(context).apply {
                text = label
                textSize = 11f
                gravity = Gravity.CENTER
                setPadding(dpInt(6f), dpInt(7f), dpInt(6f), dpInt(7f))
                setOnClickListener {
                    workingSpec = workingSpec.copy(singleFingerDragMode = mode)
                    refreshUi()
                    listener.onSingleFingerDragModeChanged(mode)
                }
            }
            singleDragButtons[mode] = btn
            singleDragRow.addView(
                btn,
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx < 2) marginEnd = dpInt(5f)
                }
            )
        }
        contentRoot.addView(singleDragRow, lpBottom(6f))

        // Gesture switches row: double-tap hold drag / auto keyboard on input / long-press drag
        val gestureToggleRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        doubleTapDragToggleBtn = makeToggleChip {
            val nextMode = if (workingSpec.doubleTapDragMode == RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG) {
                RemoteSessionConfig.DoubleTapDragMode.OFF
            } else {
                RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG
            }
            workingSpec = workingSpec.copy(doubleTapDragMode = nextMode)
            refreshUi()
            listener.onDoubleTapDragModeChanged(nextMode)
        }
        autoKeyboardToggleBtn = makeToggleChip {
            val next = !workingSpec.autoKeyboardOnInput
            workingSpec = workingSpec.copy(autoKeyboardOnInput = next)
            refreshUi()
            listener.onAutoKeyboardOnInputToggled(next)
        }
        longPressDragToggleBtn = makeToggleChip {
            val next = !workingSpec.longPressDragEnabled
            workingSpec = workingSpec.copy(longPressDragEnabled = next)
            refreshUi()
            listener.onLongPressDragToggled(next)
        }
        listOf(doubleTapDragToggleBtn, autoKeyboardToggleBtn, longPressDragToggleBtn).forEachIndexed { idx, btn ->
            gestureToggleRow.addView(
                btn,
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx < 2) marginEnd = dpInt(4f)
                }
            )
        }
        contentRoot.addView(gestureToggleRow, lpBottom(6f))

        val toggleRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        vMouseToggleBtn = makeToggleChip {
            val next = !workingSpec.virtualMouseEnabled
            workingSpec = workingSpec.copy(virtualMouseEnabled = next)
            refreshUi()
            listener.onVirtualMouseToggled(next)
        }
        audioToggleBtn = makeToggleChip {
            val next = !workingSpec.audioEnabled
            workingSpec = workingSpec.copy(audioEnabled = next)
            refreshUi()
            listener.onAudioToggled(next)
        }
        viewOnlyToggleBtn = makeToggleChip {
            val next = !workingSpec.viewOnly
            workingSpec = workingSpec.copy(viewOnly = next)
            refreshUi()
            listener.onViewOnlyToggled(next)
        }
        clipToggleBtn = makeToggleChip {
            val next = !workingSpec.clipboardAutoSync
            workingSpec = workingSpec.copy(clipboardAutoSync = next)
            refreshUi()
            listener.onClipboardSyncToggled(next)
        }
        listOf(vMouseToggleBtn, audioToggleBtn, viewOnlyToggleBtn, clipToggleBtn).forEachIndexed { idx, btn ->
            toggleRow.addView(
                btn,
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx < 3) marginEnd = dpInt(4f)
                }
            )
        }
        contentRoot.addView(toggleRow, lpBottom(6f))

        // Virtual mouse size selector (3 compact presets, applied live & persisted)
        contentRoot.addView(sectionLabel("悬浮鼠标尺寸"))
        val vMouseSizeRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(
            RemoteSessionConfig.VirtualMouseSize.STANDARD to "标准",
            RemoteSessionConfig.VirtualMouseSize.LARGE to "偏大",
            RemoteSessionConfig.VirtualMouseSize.XLARGE to "超大",
        ).forEachIndexed { idx, (sizeOption, label) ->
            val btn = TextView(context).apply {
                text = label
                textSize = 11f
                gravity = Gravity.CENTER
                setPadding(dpInt(6f), dpInt(7f), dpInt(6f), dpInt(7f))
                setOnClickListener {
                    workingSpec = workingSpec.copy(virtualMouseSize = sizeOption)
                    refreshUi()
                    listener.onVirtualMouseSizeChanged(sizeOption)
                }
            }
            virtualMouseSizeButtons[sizeOption] = btn
            vMouseSizeRow.addView(
                btn,
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx < 2) marginEnd = dpInt(5f)
                }
            )
        }
        contentRoot.addView(vMouseSizeRow, lpBottom(10f))

        // Quick zoom presets (1.0x / 1.5x / 2.0x) for effortless single-finger panning on small screens
        contentRoot.addView(sectionLabel("画面快捷缩放（放大后单指随时自由平移看细节）"))
        val zoomRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(1.0f to "1.0x 全览", 1.5f to "1.5x 清晰", 2.0f to "2.0x 细节").forEachIndexed { idx, (scaleVal, label) ->
            val btn = TextView(context).apply {
                text = label
                textSize = 11f
                gravity = Gravity.CENTER
                setPadding(dpInt(6f), dpInt(7f), dpInt(6f), dpInt(7f))
                setOnClickListener {
                    currentZoomScale = scaleVal
                    refreshUi()
                    listener.onQuickZoomSelected(scaleVal)
                }
            }
            zoomPresetButtons[scaleVal] = btn
            zoomRow.addView(
                btn,
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx < 2) marginEnd = dpInt(5f)
                }
            )
        }
        contentRoot.addView(zoomRow, lpBottom(10f))

        // Section 5: Anti-misclick Rail Dock
        contentRoot.addView(sectionLabel("工具条停靠位置（已检测三大键位于：${navSideLabel(navSide)}）"))
        val dockRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(
            RemoteAntiMisclickLayout.RailDockPreference.AUTO_OPPOSITE to "自动避让",
            RemoteAntiMisclickLayout.RailDockPreference.LEFT to "左侧",
            RemoteAntiMisclickLayout.RailDockPreference.RIGHT to "右侧",
            RemoteAntiMisclickLayout.RailDockPreference.TOP to "顶边",
            RemoteAntiMisclickLayout.RailDockPreference.FLOATING to "悬浮",
        ).forEach { (pref, label) ->
            val btn = TextView(context).apply {
                text = label
                textSize = 11f
                gravity = Gravity.CENTER
                setPadding(dpInt(4f), dpInt(6f), dpInt(4f), dpInt(6f))
                setOnClickListener {
                    workingSpec = workingSpec.copy(railDock = pref)
                    refreshUi()
                    listener.onRailDockChanged(pref)
                }
            }
            dockButtons[pref] = btn
            dockRow.addView(btn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpInt(4f) })
        }
        contentRoot.addView(dockRow, lpBottom(4f))

        navConflictBanner = TextView(context).apply {
            text = "提醒：当前手动选择与手机系统三大键同侧，建议改用「自动避让」或「顶边」彻底防止误触！"
            textSize = 10.5f
            setTextColor(Color.parseColor("#FCA5A5"))
            visibility = View.GONE
        }
        contentRoot.addView(navConflictBanner, lpBottom(10f))

        // Section 5.5: Idle & background auto-disconnect to release PC GPU/memory
        contentRoot.addView(sectionLabel("无操作自动断开释电脑"))
        val idleRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(
            5 to "5分",
            10 to "10分",
            15 to "15分",
            30 to "30分",
            0 to "关闭",
        ).forEachIndexed { idx, (minutes, label) ->
            val btn = TextView(context).apply {
                text = label
                textSize = 11f
                gravity = Gravity.CENTER
                setPadding(dpInt(4f), dpInt(6f), dpInt(4f), dpInt(6f))
                setOnClickListener {
                    workingSpec = workingSpec.copy(idleAutoDisconnectMin = minutes)
                    refreshUi()
                    listener.onIdleAutoDisconnectChanged(minutes)
                }
            }
            idleTimeoutButtons[minutes] = btn
            idleRow.addView(
                btn,
                LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    if (idx < 4) marginEnd = dpInt(4f)
                }
            )
        }
        contentRoot.addView(idleRow, lpBottom(4f))

        val bgReleaseHint = TextView(context).apply {
            val bgSec = RemoteIdleGuard.normalizeBgGraceSec(workingSpec.bgAutoDisconnectSec)
            text = "切后台超 ${bgSec} 秒也将自动释放电脑占用"
            textSize = 10.5f
            setTextColor(Color.parseColor("#94A3B8"))
        }
        contentRoot.addView(bgReleaseHint, lpBottom(10f))

        // Section 6: Quick utilities & Disconnect actions
        val utilRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        val resetZoomBtn = actionButton("重置缩放 1x", Color.parseColor("#44334155"), Color.WHITE) {
            listener.onResetZoom()
            listener.onCloseDrawer()
        }
        val pasteClipBtn = actionButton("直贴手机剪贴板", Color.parseColor("#3322C55E"), Color.parseColor("#86EFAC")) {
            listener.onPastePhoneClipboardNow()
            listener.onCloseDrawer()
        }
        utilRow.addView(resetZoomBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpInt(6f) })
        utilRow.addView(pasteClipBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        contentRoot.addView(utilRow, lpBottom(8f))

        val exitRow = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        val disconnectBtn = actionButton("断开远控", Color.parseColor("#66475569"), Color.WHITE) {
            listener.onDisconnect(releaseGpuImmediately = false)
        }
        val stopGpuBtn = actionButton("断开并释放电脑显卡", Color.parseColor("#AAEF4444"), Color.WHITE) {
            listener.onDisconnect(releaseGpuImmediately = true)
        }
        exitRow.addView(disconnectBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dpInt(6f) })
        exitRow.addView(stopGpuBtn, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        contentRoot.addView(exitRow)

        addView(contentRoot, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
        refreshUi()
    }

    fun updateLiveTelemetry(fps: Int, decodeMs: Double, rttMs: Int) {
        currentFpsStat = fps
        currentDecodeMs = decodeMs
        currentRttMs = rttMs
        refreshTelemetryAndBitrateText()
    }

    private fun refreshTelemetryAndBitrateText() {
        val effKbps = workingSpec.effectiveBitrateKbps()
        val mbMin = RemoteSessionConfig.estimateMbPerMinute(effKbps)
        val rttText = if (currentRttMs >= 0) "${currentRttMs}ms" else "--"
        val decText = if (currentDecodeMs > 0.0) String.format("%.1fms", currentDecodeMs) else "--"
        telemetryText.text = "${workingSpec.transport.label} · 实测 ${currentFpsStat}fps · 硬解 $decText · 延迟 $rttText · 约 ${mbMin} MB/分"
        val limitHint = when (workingSpec.transport) {
            RemoteSessionConfig.TransportKind.RELAY_443 -> "（5G 443 中继上限 20M）"
            RemoteSessionConfig.TransportKind.P2P -> "（5G P2P 上限 25M）"
            RemoteSessionConfig.TransportKind.LAN -> "（局域网最高 80M）"
        }
        bitrateValueText.text = "码率：${effKbps / 1000} Mbps $limitHint"
    }

    private fun refreshUi() {
        refreshTelemetryAndBitrateText()
        for ((fps, btn) in fpsButtons) {
            styleSelectable(btn, workingSpec.fps == fps)
        }
        for ((mode, btn) in displayButtons) {
            styleSelectable(btn, workingSpec.displayMode == mode)
        }
        styleSelectable(touchDirectBtn, workingSpec.touchMode == RemoteSessionConfig.TouchControlMode.DIRECT)
        styleSelectable(touchTrackpadBtn, workingSpec.touchMode == RemoteSessionConfig.TouchControlMode.TRACKPAD)

        for ((mode, btn) in singleDragButtons) {
            styleSelectable(btn, workingSpec.singleFingerDragMode == mode)
        }
        val dtDragOn = workingSpec.doubleTapDragMode == RemoteSessionConfig.DoubleTapDragMode.LEFT_HOLD_DRAG
        doubleTapDragToggleBtn.text = if (dtDragOn) "双击拖动 开" else "双击拖动 关"
        styleSelectable(doubleTapDragToggleBtn, dtDragOn)

        autoKeyboardToggleBtn.text = if (workingSpec.autoKeyboardOnInput) "自动键盘 开" else "自动键盘 关"
        styleSelectable(autoKeyboardToggleBtn, workingSpec.autoKeyboardOnInput)

        longPressDragToggleBtn.text = if (workingSpec.longPressDragEnabled) "长按划选 开" else "长按划选 关"
        styleSelectable(longPressDragToggleBtn, workingSpec.longPressDragEnabled)

        vMouseToggleBtn.text = if (workingSpec.virtualMouseEnabled) "虚拟鼠 开" else "虚拟鼠 关"
        styleSelectable(vMouseToggleBtn, workingSpec.virtualMouseEnabled)
        for ((sizeOption, btn) in virtualMouseSizeButtons) {
            styleSelectable(btn, workingSpec.virtualMouseSize == sizeOption)
        }
        audioToggleBtn.text = if (workingSpec.audioEnabled) "声音 开" else "声音 关"
        styleSelectable(audioToggleBtn, workingSpec.audioEnabled)
        viewOnlyToggleBtn.text = if (workingSpec.viewOnly) "仅观看 开" else "仅观看 关"
        styleSelectable(viewOnlyToggleBtn, workingSpec.viewOnly)
        clipToggleBtn.text = if (workingSpec.clipboardAutoSync) "剪贴板 开" else "剪贴板 关"
        styleSelectable(clipToggleBtn, workingSpec.clipboardAutoSync)

        for ((scaleVal, btn) in zoomPresetButtons) {
            styleSelectable(btn, abs(currentZoomScale - scaleVal) < 0.08f)
        }

        for ((pref, btn) in dockButtons) {
            styleSelectable(btn, workingSpec.railDock == pref)
        }
        val normalizedIdleMin = RemoteIdleGuard.normalizeIdleTimeoutMin(workingSpec.idleAutoDisconnectMin)
        for ((minutes, btn) in idleTimeoutButtons) {
            styleSelectable(btn, normalizedIdleMin == minutes)
        }
        val decision = RemoteAntiMisclickLayout.resolveEffectiveRailDock(workingSpec.railDock, navSide)
        navConflictBanner.visibility = if (decision.hasNavConflict) View.VISIBLE else View.GONE
    }

    private fun styleSelectable(btn: TextView, active: Boolean) {
        btn.background = chipBg(if (active) Color.parseColor("#DD0EA5E9") else Color.parseColor("#44334155"))
        btn.setTextColor(if (active) Color.WHITE else Color.parseColor("#CBD5E1"))
    }

    private fun sectionLabel(textStr: String): TextView = TextView(context).apply {
        text = textStr
        textSize = 11f
        setTextColor(Color.parseColor("#94A3B8"))
        setPadding(0, 0, 0, dpInt(4f))
    }

    private fun makeToggleChip(onClick: () -> Unit): TextView = TextView(context).apply {
        textSize = 10.5f
        gravity = Gravity.CENTER
        setPadding(dpInt(4f), dpInt(7f), dpInt(4f), dpInt(7f))
        setOnClickListener { onClick() }
    }

    private fun actionButton(label: String, bg: Int, fg: Int, onClick: () -> Unit): TextView =
        TextView(context).apply {
            text = label
            textSize = 12f
            gravity = Gravity.CENTER
            setTextColor(fg)
            background = chipBg(bg)
            setPadding(dpInt(8f), dpInt(9f), dpInt(8f), dpInt(9f))
            setOnClickListener { onClick() }
        }

    private fun chipBg(color: Int): GradientDrawable = GradientDrawable().apply {
        shape = GradientDrawable.RECTANGLE
        cornerRadius = dp(10f)
        setColor(color)
    }

    private fun lpBottom(bottomDp: Float): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = dpInt(bottomDp) }

    private fun navSideLabel(side: RemoteAntiMisclickLayout.SystemNavSide): String = when (side) {
        RemoteAntiMisclickLayout.SystemNavSide.RIGHT -> "屏幕右侧"
        RemoteAntiMisclickLayout.SystemNavSide.LEFT -> "屏幕左侧"
        RemoteAntiMisclickLayout.SystemNavSide.BOTTOM -> "屏幕底部"
        RemoteAntiMisclickLayout.SystemNavSide.NONE -> "手势无按键"
    }
}
