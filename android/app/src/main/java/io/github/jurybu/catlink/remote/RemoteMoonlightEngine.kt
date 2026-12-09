package io.github.jurybu.catlink.remote

import android.content.Context
import android.os.Build
import android.view.Surface
import com.limelight.nvstream.NvConnection
import com.limelight.nvstream.NvConnectionListener
import com.limelight.nvstream.StreamConfiguration
import com.limelight.nvstream.http.ComputerDetails
import com.limelight.nvstream.http.NvApp
import com.limelight.nvstream.http.NvHTTP
import com.limelight.nvstream.http.PairingManager
import com.limelight.nvstream.input.KeyboardPacket
import com.limelight.nvstream.input.MouseButtonPacket
import com.limelight.nvstream.jni.MoonBridge
import io.github.jurybu.catlink.CatLinkDiagLogger
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLHandshakeException
import kotlin.math.roundToInt

/**
 * Encapsulates Moonlight/Apollo pairing (zero manual PIN via CatLink Bridge with strict JSON
 * confirmation & backoff retries), streaming session lifecycle, sequenced Windows hotkey dispatch,
 * RTT telemetry, and deterministic serialized cleanup.
 */
class RemoteMoonlightEngine(
    private val appContext: Context,
    private val cryptoProvider: RemoteCryptoProvider,
    private val clipboardBridge: RemoteClipboardBridge,
    private val callbacks: EngineCallbacks,
) {
    interface EngineCallbacks {
        fun onStatusChanged(stageText: String, isConnected: Boolean)
        fun onStreamSizeReady(width: Int, height: Int)
        fun onStatsUpdated(fps: Int, decodeMs: Double, rttMs: Int)
        fun onError(message: String, fatal: Boolean)
        fun onSessionTerminated(errorCode: Int)
    }

    private val stateLock = Any()
    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-remote-engine").apply { isDaemon = true }
    }
    private val inputExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-remote-input").apply { isDaemon = true }
    }

    private val stopped = AtomicBoolean(false)
    private val started = AtomicBoolean(false)

    @Volatile
    private var connection: NvConnection? = null

    @Volatile
    private var nvConnStarted: Boolean = false

    @Volatile
    private var nvConnFailedBeforeAcquire: Boolean = false

    @Volatile
    private var videoDecoder: RemoteVideoDecoder? = null

    @Volatile
    private var audioPlayer: RemoteAudioPlayer? = null

    @Volatile
    private var connected: Boolean = false

    fun isConnected(): Boolean = connected && !stopped.get()

    fun setAudioEnabled(enabled: Boolean) {
        audioPlayer?.setAudioEnabled(enabled)
    }

    fun startSession(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        endpointHost: String,
        endpointHttpPort: Int,
        endpointHttpsPort: Int,
        surface: Surface,
    ) {
        if (!started.compareAndSet(false, true)) return
        stopped.set(false)
        worker.execute {
            try {
                runConnectFlow(spec, endpointHost, endpointHttpPort, endpointHttpsPort, surface)
            } catch (t: Throwable) {
                if (!stopped.get()) {
                    val msg = t.message?.takeIf { it.isNotBlank() } ?: t.javaClass.simpleName
                    CatLinkDiagLogger.log("ERROR", "RemoteEngine", "Connect flow failed: $msg")
                    callbacks.onError("连接远程桌面失败：$msg", fatal = true)
                }
            }
        }
    }

    private fun runConnectFlow(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        endpointHost: String,
        endpointHttpPort: Int,
        endpointHttpsPort: Int,
        surface: Surface,
    ) {
        callbacks.onStatusChanged("正在握手 ${spec.deviceName}...", isConnected = false)
        val addrTuple = ComputerDetails.AddressTuple(endpointHost, endpointHttpPort)
        // Align with NvHTTP.java canonical client UID so Bridge & Apollo pairing state stay consistent
        val clientUid = CANONICAL_MOONLIGHT_UID
        var serverCert: X509Certificate? = cryptoProvider.loadPairedServerCert(spec.deviceId)

        val nvHttp = NvHTTP(addrTuple, endpointHttpsPort, clientUid, serverCert, cryptoProvider)
        val serverInfo = nvHttp.getServerInfo(true)
        if (stopped.get()) return
        val pairState = nvHttp.getPairState(serverInfo)
        val parsedHttpsPort = nvHttp.getHttpsPort(serverInfo).takeIf { it > 0 } ?: endpointHttpsPort
        // When streaming via 127.0.0.1 loopback relay tunnel, stay on the bound tunnel HTTPS port
        val resolvedHttpsPort = if (endpointHost == "127.0.0.1" && parsedHttpsPort != endpointHttpsPort) {
            endpointHttpsPort
        } else {
            parsedHttpsPort
        }

        if (pairState != PairingManager.PairState.PAIRED || serverCert == null) {
            val pairedCert = performAutoPinPairing(spec, nvHttp, serverInfo, clientUid) ?: return
            cryptoProvider.savePairedServerCert(spec.deviceId, pairedCert)
            serverCert = pairedCert
        }

        if (stopped.get()) return
        callbacks.onStatusChanged("正在启动高刷编码桌面...", isConnected = false)

        val appList = try {
            val pairedHttp = NvHTTP(addrTuple, resolvedHttpsPort, clientUid, serverCert, cryptoProvider)
            pairedHttp.appList
        } catch (sslErr: SSLHandshakeException) {
            // Saved host certificate changed/rotated: clear stale pin and auto-pair once cleanly
            CatLinkDiagLogger.log("WARN", "RemoteEngine", "Host cert mismatch (${sslErr.message}), re-pairing cleanly")
            cryptoProvider.clearPairedServerCert(spec.deviceId)
            val freshHttp = NvHTTP(addrTuple, resolvedHttpsPort, clientUid, null, cryptoProvider)
            val freshInfo = freshHttp.getServerInfo(true)
            val repairedCert = performAutoPinPairing(spec, freshHttp, freshInfo, clientUid) ?: return
            cryptoProvider.savePairedServerCert(spec.deviceId, repairedCert)
            serverCert = repairedCert
            NvHTTP(addrTuple, resolvedHttpsPort, clientUid, serverCert, cryptoProvider).appList
        }

        if (stopped.get()) return
        val targetApp = selectTargetApp(appList, spec)

        val hevcMask = if (spec.preferHevc) {
            MoonBridge.VIDEO_FORMAT_H265 or MoonBridge.VIDEO_FORMAT_H264
        } else {
            MoonBridge.VIDEO_FORMAT_H264
        }
        val remoteCfg = when (spec.transport) {
            RemoteSessionConfig.TransportKind.LAN -> StreamConfiguration.STREAM_CFG_LOCAL
            else -> StreamConfiguration.STREAM_CFG_REMOTE
        }
        val packetSize = if (spec.transport == RemoteSessionConfig.TransportKind.LAN) 1392 else 1024

        val streamConfig = StreamConfiguration.Builder()
            .setApp(targetApp)
            .setResolution(spec.width, spec.height)
            .setRefreshRate(spec.fps)
            .setLaunchRefreshRate(spec.fps)
            .setClientRefreshRateX100(spec.fps * 100)
            .setBitrate(spec.effectiveBitrateKbps())
            .setMaxPacketSize(packetSize)
            .setRemoteConfiguration(remoteCfg)
            .setSupportedVideoFormats(hevcMask)
            .setAudioConfiguration(MoonBridge.AUDIO_CONFIGURATION_STEREO)
            .enableLocalAudioPlayback(false)
            .setEnableSops(false)
            .enableAdaptiveResolution(false)
            .setColorSpace(MoonBridge.COLORSPACE_REC_709)
            .setColorRange(MoonBridge.COLOR_RANGE_LIMITED)
            .build()

        val decoder = RemoteVideoDecoder(
            renderSurface = surface,
            onStatsUpdate = { fps, avgMs ->
                if (!stopped.get()) callbacks.onStatsUpdated(fps, avgMs, queryEstimatedRttMs())
            },
            onStreamSizeReady = { w, h ->
                if (!stopped.get()) callbacks.onStreamSizeReady(w, h)
            },
        )
        val audio = RemoteAudioPlayer(initialEnabled = spec.audioEnabled)
        val conn = NvConnection(
            appContext,
            addrTuple,
            resolvedHttpsPort,
            clientUid,
            streamConfig,
            cryptoProvider,
            serverCert,
        )

        val listener = object : NvConnectionListener {
            override fun stageStarting(stage: String) {
                if (!stopped.get()) {
                    callbacks.onStatusChanged("建立通路：$stage", isConnected = false)
                }
            }

            override fun stageComplete(stage: String) {
                CatLinkDiagLogger.log("INFO", "RemoteEngine", "Stage complete: $stage")
            }

            override fun stageFailed(stage: String, portFlags: Int, errorCode: Int) {
                // Any stageFailed before connectionStarted means NvConnection either never acquired
                // connectionAllowed (startApp failed) or already released it in ret != 0 (NvConnection.java:445).
                if (!connected) {
                    nvConnFailedBeforeAcquire = true
                }
                if (!stopped.get()) {
                    CatLinkDiagLogger.log("ERROR", "RemoteEngine", "Stage failed: $stage code=$errorCode ports=$portFlags")
                    callbacks.onError("阶段 $stage 失败（错误码 $errorCode）", fatal = true)
                }
            }

            override fun connectionStarted() {
                connected = true
                callbacks.onStatusChanged("已连接 · ${spec.transport.label}", isConnected = true)
            }

            override fun connectionTerminated(errorCode: Int) {
                connected = false
                if (!stopped.get()) {
                    CatLinkDiagLogger.log("WARN", "RemoteEngine", "Connection terminated code=$errorCode")
                    callbacks.onSessionTerminated(errorCode)
                }
            }

            override fun connectionStatusUpdate(connectionStatus: Int) {
                if (!stopped.get() && connectionStatus == MoonBridge.CONN_STATUS_POOR) {
                    callbacks.onStatusChanged("当前网络波动，正在稳流", isConnected = true)
                }
            }

            override fun displayMessage(message: String) {
                if (!stopped.get() && message.isNotBlank()) {
                    callbacks.onError(message, fatal = false)
                }
            }

            override fun displayTransientMessage(message: String) {
                if (!stopped.get() && message.isNotBlank()) {
                    callbacks.onStatusChanged(message, isConnected = connected)
                }
            }

            override fun rumble(controllerNumber: Short, lowFreqMotor: Short, highFreqMotor: Short) {}
            override fun rumbleTriggers(controllerNumber: Short, leftTrigger: Short, rightTrigger: Short) {}
            override fun setHdrMode(enabled: Boolean, hdrMetadata: ByteArray?) {}
            override fun setMotionEventState(controllerNumber: Short, motionType: Byte, reportRateHz: Short) {}
            override fun setControllerLED(controllerNumber: Short, r: Byte, g: Byte, b: Byte) {}
        }

        // Atomic stop-check before publishing & launching NvConnection to prevent orphan sessions
        synchronized(stateLock) {
            if (stopped.get()) return
            videoDecoder = decoder
            audioPlayer = audio
            connection = conn
            nvConnStarted = true
            nvConnFailedBeforeAcquire = false
        }
        conn.start(audio, decoder, listener)
    }

    private fun performAutoPinPairing(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        nvHttp: NvHTTP,
        serverInfo: String,
        clientUid: String,
    ): X509Certificate? {
        callbacks.onStatusChanged("正在自动免 PIN 安全配对...", isConnected = false)
        val pin = PairingManager.generatePinString()
        val clientName = "CatLink-${Build.MODEL ?: "Android"}".take(32)
        val pairDone = AtomicBoolean(false)

        val pinConfirmExecutor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "catlink-pin-confirm").apply { isDaemon = true }
        }
        pinConfirmExecutor.execute {
            val delaysMs = if (spec.transport == RemoteSessionConfig.TransportKind.LAN) {
                longArrayOf(250L, 450L, 750L, 1100L, 1500L)
            } else {
                longArrayOf(450L, 750L, 1100L, 1600L, 2200L)
            }
            for (delay in delaysMs) {
                if (stopped.get() || pairDone.get()) break
                try {
                    Thread.sleep(delay)
                } catch (_: InterruptedException) {
                    break
                }
                if (stopped.get() || pairDone.get()) break
                val res = clipboardBridge.confirmPinViaBridge(spec, pin, clientUid, clientName)
                if (res.accepted) {
                    break
                }
            }
        }

        val pm = nvHttp.pairingManager
        val pairExecutor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "catlink-nv-pair").apply { isDaemon = true }
        }
        val future = pairExecutor.submit<PairingManager.PairState> {
            pm.pair(serverInfo, pin)
        }
        val nextPairState = try {
            future.get(18L, TimeUnit.SECONDS)
        } catch (t: Throwable) {
            future.cancel(true)
            try {
                nvHttp.unpair()
            } catch (_: Exception) {
            }
            if (!stopped.get()) {
                callbacks.onError("自动免 PIN 配对超时，请确认目标主机网关在线后重试", fatal = true)
            }
            return null
        } finally {
            pairDone.set(true)
            pinConfirmExecutor.shutdownNow()
            pairExecutor.shutdownNow()
        }

        if (nextPairState != PairingManager.PairState.PAIRED) {
            if (!stopped.get()) {
                callbacks.onError("自动配对失败（状态：$nextPairState），请确认目标主机网关在线后重试", fatal = true)
            }
            return null
        }
        return pm.pairedCert
    }

    private fun selectTargetApp(
        appList: List<NvApp>,
        spec: RemoteSessionConfig.SessionLaunchSpec,
    ): NvApp = resolveTargetApp(appList, spec)

    fun queryEstimatedRttMs(): Int {
        return try {
            val packed = MoonBridge.getEstimatedRttInfo()
            if (packed < 0L) -1 else (packed ushr 32).toInt().coerceIn(0, 9999)
        } catch (_: Throwable) {
            -1
        }
    }

    // --- Precision Mouse & Keyboard Input Dispatch ---

    fun sendAbsoluteMousePosition(streamPoint: RemoteCoordinateMapper.StreamPoint) {
        val c = connection ?: return
        if (!connected || stopped.get()) return
        val x = streamPoint.x.coerceIn(0, Short.MAX_VALUE.toInt()).toShort()
        val y = streamPoint.y.coerceIn(0, Short.MAX_VALUE.toInt()).toShort()
        val rw = streamPoint.refWidth.coerceIn(1, Short.MAX_VALUE.toInt()).toShort()
        val rh = streamPoint.refHeight.coerceIn(1, Short.MAX_VALUE.toInt()).toShort()
        c.sendMousePosition(x, y, rw, rh)
    }

    fun sendRelativeMouseMove(deltaX: Float, deltaY: Float) {
        val c = connection ?: return
        if (!connected || stopped.get()) return
        val dx = deltaX.roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        val dy = deltaY.roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        if (dx.toInt() != 0 || dy.toInt() != 0) {
            c.sendMouseMove(dx, dy)
        }
    }

    fun sendMouseButton(button: Byte, down: Boolean) {
        val c = connection ?: return
        if (!connected || stopped.get()) return
        if (down) {
            c.sendMouseButtonDown(button)
        } else {
            c.sendMouseButtonUp(button)
        }
    }

    fun sendLeftClickAt(streamPoint: RemoteCoordinateMapper.StreamPoint) {
        sendAbsoluteMousePosition(streamPoint)
        sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = true)
        sendMouseButton(MouseButtonPacket.BUTTON_LEFT, down = false)
    }

    fun sendRightClickAt(streamPoint: RemoteCoordinateMapper.StreamPoint) {
        sendAbsoluteMousePosition(streamPoint)
        sendMouseButton(MouseButtonPacket.BUTTON_RIGHT, down = true)
        sendMouseButton(MouseButtonPacket.BUTTON_RIGHT, down = false)
    }

    fun sendHighResScroll(deltaY: Short) {
        val c = connection ?: return
        if (!connected || stopped.get() || deltaY.toInt() == 0) return
        c.sendMouseHighResScroll(deltaY)
    }

    fun sendHighResHScroll(deltaX: Short) {
        val c = connection ?: return
        if (!connected || stopped.get() || deltaX.toInt() == 0) return
        c.sendMouseHighResHScroll(deltaX)
    }

    /**
     * Dispatches real Windows KEY_DOWN / KEY_UP when the user locks/unlocks a modifier key
     * (enabling Ctrl+Click multi-select, Ctrl+Scroll zoom, Shift+Click range selection, etc.).
     */
    fun sendModifierHold(modBit: Byte, down: Boolean, activeMask: Byte) {
        val vk = modifierBitToLeftVk(modBit) ?: return
        submitInputSafe {
            val c = connection ?: return@submitInputSafe
            if (!connected || stopped.get()) return@submitInputSafe
            val dir = if (down) KeyboardPacket.KEY_DOWN else KeyboardPacket.KEY_UP
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), dir, activeMask, 0)
        }
    }

    fun sendKeyTap(vkCode: Int, modifiers: Byte = 0) {
        sendSequencedChord(listOf(vkCode), modifiers)
    }

    fun sendShortcutCombo(combo: RemoteKeyboardLayout.ShortcutCombo) {
        if (combo.vkCodes.isEmpty()) return
        sendSequencedChord(combo.vkCodes, combo.modifiers)
    }

    /**
     * Sends Windows keyboard chords with proper Left-VK codes, incremental modifier bitmask
     * transitions, and brief 12ms inter-key pacing so Windows Shell global hotkeys
     * (Win+Shift+S, Win+D, Alt+Tab, Ctrl+Shift+Esc) trigger reliably every time.
     */
    private fun sendSequencedChord(vkCodes: List<Int>, targetModifiers: Byte) {
        submitInputSafe {
            val c = connection ?: return@submitInputSafe
            if (!connected || stopped.get()) return@submitInputSafe
            dispatchSequencedChordSync(c, vkCodes, targetModifiers)
        }
    }

    private fun sleepInputPacing(ms: Long): Boolean {
        if (ms <= 0L) return true
        return try {
            Thread.sleep(ms)
            !stopped.get()
        } catch (_: InterruptedException) {
            false
        }
    }

    private fun dispatchSequencedChordSync(
        c: NvConnection,
        vkCodes: List<Int>,
        targetModifiers: Byte,
    ): Boolean {
        if (!connected || stopped.get() || vkCodes.isEmpty()) return false
        val modEntries = modifierBitmaskToPairs(targetModifiers)
        val pressedMods = ArrayList<Pair<Byte, Int>>(modEntries.size)
        val pressedVks = ArrayList<Int>(vkCodes.size)
        var activeMask = 0
        var completed = false
        try {
            for ((bit, vk) in modEntries) {
                activeMask = activeMask or bit.toInt()
                c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_DOWN, activeMask.toByte(), 0)
                pressedMods.add(bit to vk)
            }
            if (modEntries.isNotEmpty() && !sleepInputPacing(14L)) {
                return false
            }
            for (vk in vkCodes) {
                c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_DOWN, activeMask.toByte(), 0)
                pressedVks.add(vk)
            }
            if (!sleepInputPacing(14L)) {
                return false
            }
            for (vk in pressedVks.asReversed()) {
                c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_UP, activeMask.toByte(), 0)
            }
            pressedVks.clear()
            if (modEntries.isNotEmpty() && !sleepInputPacing(12L)) {
                return false
            }
            for ((bit, vk) in pressedMods.asReversed()) {
                activeMask = activeMask and bit.toInt().inv()
                c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_UP, activeMask.toByte(), 0)
            }
            pressedMods.clear()
            completed = true
            return true
        } finally {
            // Always emit remaining KEY_UPs on interruption/teardown so Shift/Ctrl never sticks on host
            if (!completed && (pressedVks.isNotEmpty() || pressedMods.isNotEmpty())) {
                try {
                    for (vk in pressedVks.asReversed()) {
                        c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_UP, activeMask.toByte(), 0)
                    }
                    for ((bit, vk) in pressedMods.asReversed()) {
                        activeMask = activeMask and bit.toInt().inv()
                        c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_UP, activeMask.toByte(), 0)
                    }
                } catch (_: Throwable) {
                }
            }
        }
    }

    /**
     * Dispatches single-line or multi-line UTF-8 text in strict order on [inputExecutor].
     * Line breaks inside [text] are emitted as explicit `Shift+Enter` chords rather than raw `\n`
     * so chat/AI/browser composers insert genuine newlines instead of prematurely submitting.
     * Bare `Enter` is only dispatched at the very end when [sendFinalEnter] is true.
     */
    fun sendMultilineUtf8Text(text: String, sendFinalEnter: Boolean = false) {
        val segments = RemoteKeyboardLayout.splitMultilineImeSegments(text)
        if (segments.isEmpty() && !sendFinalEnter) return
        submitInputSafe {
            val c = connection ?: return@submitInputSafe
            if (!connected || stopped.get()) return@submitInputSafe
            for ((index, segment) in segments.withIndex()) {
                if (!connected || stopped.get()) return@submitInputSafe
                val hasMoreSegments = index < segments.lastIndex
                if (segment.isNotEmpty()) {
                    c.sendUtf8Text(segment)
                    if (hasMoreSegments || sendFinalEnter) {
                        val waitMs = RemoteKeyboardLayout.computeUtf8FollowupDelayMs(
                            segment.toByteArray(Charsets.UTF_8).size
                        )
                        if (!sleepInputPacing(waitMs)) return@submitInputSafe
                    }
                }
                if (hasMoreSegments) {
                    if (!dispatchSequencedChordSync(
                            c,
                            listOf(RemoteKeyboardLayout.VK_RETURN),
                            RemoteKeyboardLayout.MOD_SHIFT,
                        )
                    ) {
                        return@submitInputSafe
                    }
                    if (!sleepInputPacing(18L)) return@submitInputSafe
                }
            }
            if (sendFinalEnter) {
                dispatchSequencedChordSync(c, listOf(RemoteKeyboardLayout.VK_RETURN), 0)
            }
        }
    }

    fun sendUtf8Text(text: String) {
        if (text.isEmpty()) return
        if (text.indexOf('\n') >= 0 || text.indexOf('\r') >= 0) {
            sendMultilineUtf8Text(text, sendFinalEnter = false)
            return
        }
        submitInputSafe {
            val c = connection ?: return@submitInputSafe
            if (!connected || stopped.get()) return@submitInputSafe
            c.sendUtf8Text(text)
        }
    }

    private fun submitInputSafe(block: () -> Unit) {
        if (stopped.get() || inputExecutor.isShutdown) return
        try {
            inputExecutor.execute(block)
        } catch (_: Exception) {
        }
    }

    private fun modifierBitToLeftVk(bit: Byte): Int? = when (bit) {
        RemoteKeyboardLayout.MOD_CTRL -> RemoteKeyboardLayout.VK_LCONTROL
        RemoteKeyboardLayout.MOD_SHIFT -> RemoteKeyboardLayout.VK_LSHIFT
        RemoteKeyboardLayout.MOD_ALT -> RemoteKeyboardLayout.VK_LMENU
        RemoteKeyboardLayout.MOD_META -> RemoteKeyboardLayout.VK_LWIN
        else -> null
    }

    private fun modifierBitmaskToPairs(mask: Byte): List<Pair<Byte, Int>> {
        val m = mask.toInt()
        val list = ArrayList<Pair<Byte, Int>>(4)
        if ((m and RemoteKeyboardLayout.MOD_CTRL.toInt()) != 0) {
            list.add(RemoteKeyboardLayout.MOD_CTRL to RemoteKeyboardLayout.VK_LCONTROL)
        }
        if ((m and RemoteKeyboardLayout.MOD_SHIFT.toInt()) != 0) {
            list.add(RemoteKeyboardLayout.MOD_SHIFT to RemoteKeyboardLayout.VK_LSHIFT)
        }
        if ((m and RemoteKeyboardLayout.MOD_ALT.toInt()) != 0) {
            list.add(RemoteKeyboardLayout.MOD_ALT to RemoteKeyboardLayout.VK_LMENU)
        }
        if ((m and RemoteKeyboardLayout.MOD_META.toInt()) != 0) {
            list.add(RemoteKeyboardLayout.MOD_META to RemoteKeyboardLayout.VK_LWIN)
        }
        return list
    }

    /**
     * Synchronous, deterministic teardown intended to be invoked from the Activity's serialized
     * lifecycle queue so old MediaCodec/Surface/MoonBridge state is 100% released before a new
     * engine starts.
     */
    fun stopAndRelease() {
        if (!stopped.compareAndSet(false, true)) return
        connected = false

        val connToStop: NvConnection?
        val shouldCallNvStop: Boolean
        val dec: RemoteVideoDecoder?
        val aud: RemoteAudioPlayer?
        synchronized(stateLock) {
            connToStop = connection
            shouldCallNvStop = nvConnStarted && !nvConnFailedBeforeAcquire
            connection = null
            nvConnStarted = false
            dec = videoDecoder
            videoDecoder = null
            aud = audioPlayer
            audioPlayer = null
        }

        inputExecutor.shutdownNow()
        worker.shutdownNow()

        if (connToStop != null && shouldCallNvStop) {
            try {
                connToStop.stop()
            } catch (_: Throwable) {
            }
        }
        try {
            dec?.cleanup()
        } catch (_: Throwable) {
        }
        try {
            aud?.cleanup()
        } catch (_: Throwable) {
        }
    }

    companion object {
        private const val CANONICAL_MOONLIGHT_UID = "0123456789ABCDEF"

        internal fun resolveTargetApp(
            appList: List<NvApp>,
            spec: RemoteSessionConfig.SessionLaunchSpec,
        ): NvApp {
            val wantedApp = spec.recommendedAppName.trim()
            if (appList.isEmpty()) {
                return NvApp(wantedApp.ifEmpty { "Desktop" })
            }
            if (wantedApp.isNotEmpty()) {
                appList.firstOrNull { it.appName.trim().equals(wantedApp, ignoreCase = true) }?.let { return it }
                appList.firstOrNull { it.appName.contains(wantedApp, ignoreCase = true) }?.let { return it }
            }
            if (spec.displayMode == RemoteSessionConfig.DisplayMode.VIRTUAL_20_9 ||
                spec.displayMode == RemoteSessionConfig.DisplayMode.VIRTUAL_CUSTOM ||
                spec.privacyMode == RemoteSessionConfig.PrivacyMode.VIRTUAL_EXCLUSIVE
            ) {
                appList.firstOrNull { it.appName.contains("virtual", ignoreCase = true) }?.let { return it }
            }
            appList.firstOrNull { it.appName.equals("Desktop", ignoreCase = true) }?.let { return it }
            return appList.first()
        }
    }
}
