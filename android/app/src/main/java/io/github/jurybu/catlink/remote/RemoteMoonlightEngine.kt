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
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

/**
 * Encapsulates Moonlight/Apollo pairing (zero manual PIN via CatLink Bridge), streaming session
 * lifecycle, input dispatch, RTT telemetry, and deterministic native resource cleanup.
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

    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-remote-engine").apply { isDaemon = true }
    }

    private val stopped = AtomicBoolean(false)
    private val started = AtomicBoolean(false)

    @Volatile
    private var connection: NvConnection? = null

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
        val clientUid = cryptoProvider.getClientUniqueId()
        var serverCert: X509Certificate? = cryptoProvider.loadPairedServerCert(spec.deviceId)

        val nvHttp = NvHTTP(addrTuple, endpointHttpsPort, clientUid, serverCert, cryptoProvider)
        val serverInfo = nvHttp.getServerInfo(true)
        val pairState = nvHttp.getPairState(serverInfo)
        val resolvedHttpsPort = nvHttp.getHttpsPort(serverInfo).takeIf { it > 0 } ?: endpointHttpsPort

        if (pairState != PairingManager.PairState.PAIRED || serverCert == null) {
            callbacks.onStatusChanged("正在自动免 PIN 安全配对...", isConnected = false)
            val pin = PairingManager.generatePinString()
            val clientName = "CatLink-${Build.MODEL ?: "Android"}".take(32)
            val pinConfirmExecutor = Executors.newSingleThreadExecutor { r ->
                Thread(r, "catlink-pin-confirm").apply { isDaemon = true }
            }
            pinConfirmExecutor.execute {
                try {
                    // Allow /pair?phrase=getservercert to register on Apollo before submitting PIN
                    Thread.sleep(280L)
                    var ok = clipboardBridge.confirmPinViaBridge(spec, pin, clientUid, clientName)
                    if (!ok && !stopped.get()) {
                        Thread.sleep(500L)
                        ok = clipboardBridge.confirmPinViaBridge(spec, pin, clientUid, clientName)
                    }
                    CatLinkDiagLogger.log("INFO", "RemoteEngine", "Auto PIN confirmation result=$ok")
                } catch (_: Throwable) {
                }
            }
            val pm = nvHttp.pairingManager
            val nextPairState = try {
                pm.pair(serverInfo, pin)
            } finally {
                pinConfirmExecutor.shutdownNow()
            }
            if (nextPairState != PairingManager.PairState.PAIRED) {
                callbacks.onError("自动配对失败（状态：$nextPairState），请确认开发机网关在线后重试", fatal = true)
                return
            }
            val pairedCert = pm.pairedCert
            if (pairedCert != null) {
                cryptoProvider.savePairedServerCert(spec.deviceId, pairedCert)
                serverCert = pairedCert
            }
        }

        if (stopped.get()) return
        callbacks.onStatusChanged("正在启动高刷编码桌面...", isConnected = false)

        val pairedHttp = NvHTTP(addrTuple, resolvedHttpsPort, clientUid, serverCert, cryptoProvider)
        val appList = pairedHttp.appList
        val targetApp = selectTargetApp(appList, spec.displayMode)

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
                callbacks.onStatsUpdated(fps, avgMs, queryEstimatedRttMs())
            },
            onStreamSizeReady = { w, h ->
                callbacks.onStreamSizeReady(w, h)
            },
        )
        val audio = RemoteAudioPlayer(initialEnabled = spec.audioEnabled)
        videoDecoder = decoder
        audioPlayer = audio

        val conn = NvConnection(
            appContext,
            addrTuple,
            resolvedHttpsPort,
            clientUid,
            streamConfig,
            cryptoProvider,
            serverCert,
        )
        connection = conn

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

        conn.start(audio, decoder, listener)
    }

    private fun selectTargetApp(
        appList: List<NvApp>,
        displayMode: RemoteSessionConfig.DisplayMode,
    ): NvApp {
        if (appList.isEmpty()) {
            return NvApp("Desktop")
        }
        if (displayMode == RemoteSessionConfig.DisplayMode.VIRTUAL_20_9 ||
            displayMode == RemoteSessionConfig.DisplayMode.VIRTUAL_CUSTOM
        ) {
            appList.firstOrNull { it.appName.contains("Virtual", ignoreCase = true) }?.let { return it }
        }
        appList.firstOrNull { it.appName.equals("Desktop", ignoreCase = true) }?.let { return it }
        return appList.first()
    }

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
        if (!connected) return
        c.sendMousePosition(
            streamPoint.x.toShort(),
            streamPoint.y.toShort(),
            streamPoint.refWidth.toShort(),
            streamPoint.refHeight.toShort(),
        )
    }

    fun sendRelativeMouseMove(deltaX: Float, deltaY: Float) {
        val c = connection ?: return
        if (!connected) return
        val dx = deltaX.roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        val dy = deltaY.roundToInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt()).toShort()
        if (dx.toInt() != 0 || dy.toInt() != 0) {
            c.sendMouseMove(dx, dy)
        }
    }

    fun sendMouseButton(button: Byte, down: Boolean) {
        val c = connection ?: return
        if (!connected) return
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
        if (!connected || deltaY.toInt() == 0) return
        c.sendMouseHighResScroll(deltaY)
    }

    fun sendHighResHScroll(deltaX: Short) {
        val c = connection ?: return
        if (!connected || deltaX.toInt() == 0) return
        c.sendMouseHighResHScroll(deltaX)
    }

    fun sendKeyTap(vkCode: Int, modifiers: Byte = 0) {
        val c = connection ?: return
        if (!connected) return
        val modVks = modifierBitmaskToVks(modifiers)
        for (mvk in modVks) {
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(mvk), KeyboardPacket.KEY_DOWN, modifiers, 0)
        }
        val key = RemoteKeyboardLayout.toMoonlightKeyCode(vkCode)
        c.sendKeyboardInput(key, KeyboardPacket.KEY_DOWN, modifiers, 0)
        c.sendKeyboardInput(key, KeyboardPacket.KEY_UP, modifiers, 0)
        for (mvk in modVks.asReversed()) {
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(mvk), KeyboardPacket.KEY_UP, 0, 0)
        }
    }

    fun sendShortcutCombo(combo: RemoteKeyboardLayout.ShortcutCombo) {
        val c = connection ?: return
        if (!connected || combo.vkCodes.isEmpty()) return
        val modVks = modifierBitmaskToVks(combo.modifiers)
        for (mvk in modVks) {
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(mvk), KeyboardPacket.KEY_DOWN, combo.modifiers, 0)
        }
        for (vk in combo.vkCodes) {
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_DOWN, combo.modifiers, 0)
        }
        for (vk in combo.vkCodes.asReversed()) {
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(vk), KeyboardPacket.KEY_UP, combo.modifiers, 0)
        }
        for (mvk in modVks.asReversed()) {
            c.sendKeyboardInput(RemoteKeyboardLayout.toMoonlightKeyCode(mvk), KeyboardPacket.KEY_UP, 0, 0)
        }
    }

    fun sendUtf8Text(text: String) {
        val c = connection ?: return
        if (!connected || text.isEmpty()) return
        c.sendUtf8Text(text)
    }

    private fun modifierBitmaskToVks(mask: Byte): List<Int> {
        val m = mask.toInt()
        val list = ArrayList<Int>(4)
        if ((m and RemoteKeyboardLayout.MOD_CTRL.toInt()) != 0) list.add(RemoteKeyboardLayout.VK_CONTROL)
        if ((m and RemoteKeyboardLayout.MOD_SHIFT.toInt()) != 0) list.add(RemoteKeyboardLayout.VK_SHIFT)
        if ((m and RemoteKeyboardLayout.MOD_ALT.toInt()) != 0) list.add(RemoteKeyboardLayout.VK_MENU)
        if ((m and RemoteKeyboardLayout.MOD_META.toInt()) != 0) list.add(RemoteKeyboardLayout.VK_LWIN)
        return list
    }

    fun stopAndRelease() {
        if (!stopped.compareAndSet(false, true)) return
        connected = false
        val conn = connection
        connection = null
        val dec = videoDecoder
        videoDecoder = null
        val aud = audioPlayer
        audioPlayer = null

        val cleanupThread = Thread({
            try {
                conn?.stop()
            } catch (_: Throwable) {
            }
            try {
                dec?.cleanup()
            } catch (_: Throwable) {
            }
            try {
                aud?.cleanup()
            } catch (_: Throwable) {
            }
        }, "catlink-remote-cleanup")
        cleanupThread.isDaemon = true
        cleanupThread.start()
        try {
            cleanupThread.join(1200L)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        worker.shutdownNow()
    }
}
