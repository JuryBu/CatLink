package io.github.jurybu.catlink.remote

import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * Unthrottled remote streaming preferences (zero VIP paywalls: 30/60/90/120/144fps,
 * 8M/14M/30M/custom up to 80M) plus transport-aware bitrate protection for 5G TCP 443 relay.
 */
object RemoteSessionConfig {

    val ALLOWED_FPS = listOf(30, 60, 90, 120, 144)

    const val MIN_BITRATE_KBPS = 1_000
    const val MAX_LAN_BITRATE_KBPS = 80_000
    const val MAX_P2P_BITRATE_KBPS = 25_000
    const val MAX_RELAY_443_BITRATE_KBPS = 20_000
    const val DEFAULT_RELAY_443_BITRATE_KBPS = 10_000

    enum class TransportKind(val wireValue: String, val label: String) {
        LAN("lan", "局域网直连"),
        P2P("p2p", "5G P2P 打洞"),
        RELAY_443("relay_443", "云阵列 443 加密中继");

        companion object {
            fun fromWire(raw: String?): TransportKind {
                val norm = raw?.trim().orEmpty()
                if (norm.equals("relay", ignoreCase = true) || norm.equals("relay_443", ignoreCase = true)) {
                    return RELAY_443
                }
                return values().firstOrNull { it.wireValue.equals(norm, ignoreCase = true) } ?: LAN
            }
        }
    }

    enum class DisplayMode(val wireValue: String, val label: String) {
        PRIMARY("primary", "跟随电脑主屏"),
        VIRTUAL_20_9("virtual_20_9", "20:9 无黑边虚拟屏"),
        VIRTUAL_CUSTOM("virtual_custom", "自定义虚拟屏");

        companion object {
            fun fromWire(raw: String?): DisplayMode =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: PRIMARY
        }
    }

    enum class TouchControlMode(val wireValue: String, val label: String) {
        DIRECT("direct", "屏幕直触"),
        TRACKPAD("trackpad", "触控板指针");

        companion object {
            fun fromWire(raw: String?): TouchControlMode =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: DIRECT
        }
    }

    enum class SingleFingerDragMode(val wireValue: String, val label: String) {
        PAN_SCREEN("pan_screen", "平移屏幕"),
        MOVE_CURSOR("move_cursor", "移动光标"),
        LEFT_DRAG("left_drag", "左键拖动");

        companion object {
            fun fromWire(raw: String?): SingleFingerDragMode =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: PAN_SCREEN
        }
    }

    enum class DoubleTapDragMode(val wireValue: String, val label: String) {
        LEFT_HOLD_DRAG("left_hold_drag", "左键选中/拖动"),
        OFF("off", "关闭");

        companion object {
            fun fromWire(raw: String?): DoubleTapDragMode =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: LEFT_HOLD_DRAG
        }
    }

    enum class VirtualMouseSize(val wireValue: String, val label: String, val scale: Float) {
        STANDARD("standard", "标准", 1.0f),
        LARGE("large", "偏大", 1.25f),
        XLARGE("xlarge", "超大", 1.5f);

        companion object {
            fun fromWire(raw: String?): VirtualMouseSize =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: STANDARD
        }
    }

    enum class QualityPreset(val wireValue: String, val label: String, val defaultKbps: Int) {
        AUTO("auto", "自动", 14_000),
        HD_8M("hd_8m", "高清 8M", 8_000),
        UHD_14M("uhd_14m", "超清 14M", 14_000),
        RAW_30M("raw_30m", "原画 30M", 30_000),
        CUSTOM("custom", "自定义码率", 40_000);

        companion object {
            fun fromWire(raw: String?): QualityPreset =
                values().firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) }
                    ?: RAW_30M
        }
    }

    enum class PrivacyMode(val wireValue: String, val label: String) {
        NONE("none", "关闭"),
        VIRTUAL_EXCLUSIVE("virtual_exclusive", "硬件真熄屏"),
        CAPTURE_EXEMPT_CURTAIN("capture_exempt_curtain", "纯黑幕布");

        companion object {
            fun fromWire(raw: String?): PrivacyMode {
                val norm = raw?.trim().orEmpty()
                return values().firstOrNull { it.wireValue.equals(norm, ignoreCase = true) }
                    ?: NONE
            }
        }
    }

    data class SessionLaunchSpec(
        val deviceId: String,
        val deviceName: String,
        val hostAddress: String,
        val httpsPort: Int = 47984,
        val httpPort: Int = 47989,
        val sessionId: String = "",
        val ticket: String = "",
        val transport: TransportKind = TransportKind.LAN,
        val displayMode: DisplayMode = DisplayMode.PRIMARY,
        val width: Int = 2560,
        val height: Int = 1600,
        val primaryWidth: Int = 2560,
        val primaryHeight: Int = 1600,
        val fps: Int = 120,
        val bitrateKbps: Int = 30_000,
        val preferHevc: Boolean = true,
        val audioEnabled: Boolean = true,
        val viewOnly: Boolean = false,
        val touchMode: TouchControlMode = TouchControlMode.DIRECT,
        val singleFingerDragMode: SingleFingerDragMode = SingleFingerDragMode.PAN_SCREEN,
        val doubleTapDragMode: DoubleTapDragMode = DoubleTapDragMode.LEFT_HOLD_DRAG,
        val autoKeyboardOnInput: Boolean = true,
        val longPressDragEnabled: Boolean = true,
        val virtualMouseEnabled: Boolean = true,
        val virtualMouseSize: VirtualMouseSize = VirtualMouseSize.STANDARD,
        val clipboardAutoSync: Boolean = true,
        val idleAutoDisconnectMin: Int = RemoteIdleGuard.DEFAULT_IDLE_TIMEOUT_MIN,
        val bgAutoDisconnectSec: Int = RemoteIdleGuard.DEFAULT_BG_GRACE_SEC,
        val railDock: RemoteAntiMisclickLayout.RailDockPreference =
            RemoteAntiMisclickLayout.RailDockPreference.AUTO_OPPOSITE,
        val relayHost: String = "",
        val relayPort: Int = 443,
        val relaySni: String = "",
        val relayCertSha256: String = "",
        val relayNodeId: String = "",
        val privacySupported: Boolean = false,
        val privacyActive: Boolean = false,
        val privacyMode: PrivacyMode = PrivacyMode.NONE,
        val recommendedAppName: String = "",
    ) {
        fun effectiveBitrateKbps(): Int = clampBitrateForTransport(bitrateKbps, transport)

        fun toJson(): JSONObject = JSONObject()
            .put("device_id", deviceId)
            .put("device_name", deviceName)
            .put("host_address", hostAddress)
            .put("https_port", httpsPort)
            .put("http_port", httpPort)
            .put("session_id", sessionId)
            .put("ticket", ticket)
            .put("transport", transport.wireValue)
            .put("display_mode", displayMode.wireValue)
            .put("width", width)
            .put("height", height)
            .put("primary_width", primaryWidth)
            .put("primary_height", primaryHeight)
            .put("fps", normalizeFps(fps))
            .put("bitrate_kbps", effectiveBitrateKbps())
            .put("prefer_hevc", preferHevc)
            .put("audio_enabled", audioEnabled)
            .put("view_only", viewOnly)
            .put("touch_mode", touchMode.wireValue)
            .put("single_finger_drag_mode", singleFingerDragMode.wireValue)
            .put("double_tap_drag_mode", doubleTapDragMode.wireValue)
            .put("auto_keyboard_on_input", autoKeyboardOnInput)
            .put("long_press_drag_enabled", longPressDragEnabled)
            .put("virtual_mouse_enabled", virtualMouseEnabled)
            .put("virtual_mouse_size", virtualMouseSize.wireValue)
            .put("clipboard_auto_sync", clipboardAutoSync)
            .put("idle_auto_disconnect_min", RemoteIdleGuard.normalizeIdleTimeoutMin(idleAutoDisconnectMin))
            .put("bg_auto_disconnect_sec", RemoteIdleGuard.normalizeBgGraceSec(bgAutoDisconnectSec))
            .put("rail_dock", railDock.wireValue)
            .put("relay_host", relayHost)
            .put("relay_port", relayPort)
            .put("relay_sni", relaySni)
            .put("relay_cert_sha256", relayCertSha256)
            .put("relay_node_id", relayNodeId)
            .put("privacy_supported", privacySupported)
            .put("privacy_active", privacyActive)
            .put("privacy_mode", privacyMode.wireValue)
            .put("recommended_app_name", recommendedAppName)
    }

    fun normalizeFps(rawFps: Int): Int =
        ALLOWED_FPS.minByOrNull { kotlin.math.abs(it - rawFps) } ?: 60

    fun clampBitrateForTransport(requestedKbps: Int, transport: TransportKind): Int {
        val upper = when (transport) {
            TransportKind.LAN -> MAX_LAN_BITRATE_KBPS
            TransportKind.P2P -> MAX_P2P_BITRATE_KBPS
            TransportKind.RELAY_443 -> MAX_RELAY_443_BITRATE_KBPS
        }
        val base = if (requestedKbps <= 0) {
            if (transport == TransportKind.RELAY_443) DEFAULT_RELAY_443_BITRATE_KBPS else 14_000
        } else {
            requestedKbps
        }
        return base.coerceIn(MIN_BITRATE_KBPS, upper)
    }

    /**
     * Estimates cellular data consumption in MB per minute for display in the quality drawer.
     * bitrateKbps / 8 = KB/s -> * 60 / 1024 = MiB/min.
     */
    fun estimateMbPerMinute(bitrateKbps: Int): Int {
        if (bitrateKbps <= 0) return 0
        val mb = (bitrateKbps.toDouble() * 60.0) / (8.0 * 1024.0)
        return mb.roundToInt().coerceAtLeast(1)
    }

    fun parseLaunchSpec(rawJson: String): SessionLaunchSpec? {
        if (rawJson.isBlank()) return null
        return try {
            val obj = JSONObject(rawJson)
            val host = obj.optString("host_address", "").trim()
            if (host.isEmpty()) return null
            val transport = TransportKind.fromWire(obj.optString("transport", "lan"))
            val rawBitrate = obj.optInt("bitrate_kbps", 30_000)
            SessionLaunchSpec(
                deviceId = obj.optString("device_id", "dev_local").trim().ifEmpty { "dev_local" },
                deviceName = obj.optString("device_name", "我的电脑").trim().ifEmpty { "我的电脑" },
                hostAddress = host,
                httpsPort = obj.optInt("https_port", 47984).coerceIn(1, 65535),
                httpPort = obj.optInt("http_port", 47989).coerceIn(1, 65535),
                sessionId = obj.optString("session_id", "").trim(),
                ticket = obj.optString("ticket", "").trim(),
                transport = transport,
                displayMode = DisplayMode.fromWire(obj.optString("display_mode", "primary")),
                width = obj.optInt("width", 2560).coerceIn(640, 7680),
                height = obj.optInt("height", 1600).coerceIn(480, 4320),
                primaryWidth = obj.optInt("primary_width", obj.optInt("width", 2560)).coerceIn(640, 7680),
                primaryHeight = obj.optInt("primary_height", obj.optInt("height", 1600)).coerceIn(480, 4320),
                fps = normalizeFps(obj.optInt("fps", 120)),
                bitrateKbps = clampBitrateForTransport(rawBitrate, transport),
                preferHevc = obj.optBoolean("prefer_hevc", true),
                audioEnabled = obj.optBoolean("audio_enabled", true),
                viewOnly = obj.optBoolean("view_only", false),
                touchMode = TouchControlMode.fromWire(obj.optString("touch_mode", "direct")),
                singleFingerDragMode = SingleFingerDragMode.fromWire(obj.optString("single_finger_drag_mode", "pan_screen")),
                doubleTapDragMode = DoubleTapDragMode.fromWire(obj.optString("double_tap_drag_mode", "left_hold_drag")),
                autoKeyboardOnInput = obj.optBoolean("auto_keyboard_on_input", true),
                longPressDragEnabled = obj.optBoolean("long_press_drag_enabled", true),
                virtualMouseEnabled = obj.optBoolean("virtual_mouse_enabled", true),
                virtualMouseSize = VirtualMouseSize.fromWire(obj.optString("virtual_mouse_size", "standard")),
                clipboardAutoSync = obj.optBoolean("clipboard_auto_sync", true),
                idleAutoDisconnectMin = RemoteIdleGuard.normalizeIdleTimeoutMin(
                    obj.optInt("idle_auto_disconnect_min", RemoteIdleGuard.DEFAULT_IDLE_TIMEOUT_MIN)
                ),
                bgAutoDisconnectSec = RemoteIdleGuard.normalizeBgGraceSec(
                    obj.optInt("bg_auto_disconnect_sec", RemoteIdleGuard.DEFAULT_BG_GRACE_SEC)
                ),
                railDock = RemoteAntiMisclickLayout.RailDockPreference.fromWire(obj.optString("rail_dock")),
                relayHost = obj.optString("relay_host", "").trim(),
                relayPort = obj.optInt("relay_port", 443).coerceIn(1, 65535),
                relaySni = obj.optString("relay_sni", "").trim(),
                relayCertSha256 = obj.optString("relay_cert_sha256", "").trim().lowercase(),
                relayNodeId = obj.optString("relay_node_id", "").trim(),
                privacySupported = obj.optBoolean("privacy_supported", false),
                privacyActive = obj.optBoolean("privacy_active", false),
                privacyMode = PrivacyMode.fromWire(
                    if (obj.has("privacy_mode") && !obj.isNull("privacy_mode")) {
                        obj.optString("privacy_mode", "none")
                    } else {
                        "none"
                    }
                ),
                recommendedAppName = if (obj.has("recommended_app_name") && !obj.isNull("recommended_app_name")) {
                    obj.optString("recommended_app_name", "").trim()
                } else {
                    ""
                },
            )
        } catch (_: Exception) {
            null
        }
    }
}
