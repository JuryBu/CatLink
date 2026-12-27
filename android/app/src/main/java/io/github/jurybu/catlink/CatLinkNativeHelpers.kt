package io.github.jurybu.catlink

import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.util.Base64
import java.util.Locale
import kotlin.math.ceil

/**
 * Pure Kotlin helpers with zero Android Framework dependencies so every routing,
 * URI matching, notification channel policy, viewport insets calculation, and 5G
 * thumbnail payload rule can be thoroughly unit-tested on a plain JVM.
 */
object CatLinkNativeHelpers {

    const val SOUND_STYLE_CLASSIC = "classic"
    const val SOUND_STYLE_BUBBLE = "bubble"
    const val SOUND_STYLE_CHIME = "chime"
    const val SOUND_STYLE_SYSTEM = "system"
    const val DEFAULT_SOUND_STYLE = SOUND_STYLE_CLASSIC

    val VALID_SOUND_STYLES: Set<String> = setOf(
        SOUND_STYLE_CLASSIC,
        SOUND_STYLE_BUBBLE,
        SOUND_STYLE_CHIME,
        SOUND_STYLE_SYSTEM,
    )

    const val LEGACY_CHANNEL_MESSAGES = "catlink_messages"
    val LEGACY_V2_CHANNELS: List<String> = listOf(
        "catlink_msg_v2_classic",
        "catlink_msg_v2_bubble",
        "catlink_msg_v2_chime",
        "catlink_msg_v2_system",
    )
    const val CHANNEL_MESSAGES_CLASSIC = "catlink_msg_v3_classic"
    const val CHANNEL_MESSAGES_BUBBLE = "catlink_msg_v3_bubble"
    const val CHANNEL_MESSAGES_CHIME = "catlink_msg_v3_chime"
    const val CHANNEL_MESSAGES_SYSTEM = "catlink_msg_v3_system"
    const val RAW_SOUND_CLASSIC = "catlink_ding_classic"
    const val RAW_SOUND_BUBBLE = "catlink_bubble"
    const val RAW_SOUND_CHIME = "catlink_chime"
    const val CHANNEL_ADB_AUTH = "catlink_adb_auth_v1"
    const val CHANNEL_ADB_ACTIVE = "catlink_adb_active_v1"

    const val MAX_THUMB_UPLOAD_BYTES = 128L * 1024L
    const val MAX_THUMB_JSON_BODY_BYTES = 192L * 1024L

    const val DIAG_LOG_MAX_BYTES = 256 * 1024
    const val DIAG_LOG_KEEP_BYTES = 160 * 1024
    const val CRASH_LOG_MAX_BYTES = 64 * 1024
    const val DIAG_REPORT_MAX_BYTES = 384 * 1024
    const val MAX_DIAG_LINE_LEN = 512

    const val CLOUD_5G_FOREGROUND_PING_INTERVAL_MS = 25_000L
    const val CLOUD_5G_FOREGROUND_PONG_TIMEOUT_MS = 60_000L
    const val CLOUD_5G_FOREGROUND_READ_IDLE_TIMEOUT_MS = 60_000

    const val CLOUD_5G_BACKGROUND_PING_INTERVAL_MS = 60_000L
    const val CLOUD_5G_BACKGROUND_PONG_TIMEOUT_MS = 135_000L
    const val CLOUD_5G_BACKGROUND_READ_IDLE_TIMEOUT_MS = 135_000

    const val RECONNECT_BACKOFF_MIN_MS = 1_000L
    const val RECONNECT_BACKOFF_MAX_FOREGROUND_MS = 30_000L
    const val RECONNECT_BACKOFF_MAX_BACKGROUND_MS = 180_000L

    private val PAIRING_URI_REGEX = Regex(
        "^catlink://(?:pair|p2|p3|f1|friend|d1|a1)(?:$|[/#?].*)$",
        RegexOption.IGNORE_CASE,
    )

    private val PAIRING_URI_SECRET_REGEX = Regex(
        "catlink://(?:p2|p3|pair|f1|friend|d1|a1)[^\\s\"'<>]+",
        RegexOption.IGNORE_CASE,
    )

    private val RECOVERY_CODE_REGEX = Regex(
        "(?<![0-9A-Za-z])(?:[0-9A-HJKMNP-TV-Z]{4}(?:[-_\\s]+[0-9A-HJKMNP-TV-Z]{4}){13}|[0-9A-HJKMNP-TV-Z]{56})(?![0-9A-Za-z])",
        RegexOption.IGNORE_CASE,
    )

    private val SOCIAL_MEDIA_BUNDLE_ID_REGEX = Regex(
        "^[A-Za-z0-9_.-]{4,96}$"
    )

    private val THUMB_PUT_PATH_REGEX = Regex(
        "^/api/v1/files/([a-zA-Z0-9_-]{8,64})/thumb$"
    )

    private val BEARER_TOKEN_REGEX = Regex(
        "Bearer\\s+[A-Za-z0-9._~+/=-]{6,}",
        RegexOption.IGNORE_CASE,
    )

    private val QUERY_SECRET_REGEX = Regex(
        "([?&](?:token|auth_token|access_token|secret|cluster_secret|hmac|signature|password|master_seed|device_ed25519_seed|account_sync_key|local_store_key|dm_epoch_key|room_epoch_key|wrapped_master_seed|wrapped_device_seed|transfer_key|d1_key|file_key_b64|file_key_hex|device_enroll_token|domain_root_seed|domain_root_sk|wrapped_domain_root_seed|tenant_root_key|lan_auth_key|operator_ed25519_sk|operator_ed25519_seed|operator_cert|delegation_cert|operator_delegation_cert|tenant_grant_cert|access_pass_a1|access_pass_uri|array_access_pass_b64|hook_token)=)[^&\\s\"'<>]+",
        RegexOption.IGNORE_CASE,
    )

    private val JSON_SECRET_REGEX = Regex(
        "(\"(?:auth_token|cluster_secret|local_bridge_secret|token_proof|token_proof_v2|sync_proof|sync_proof_v2|sync_proof_v3|ticket|hmac|password|secret|token|pair_code|pairCode|account_master_seed|master_seed|device_ed25519_seed|account_sync_key|local_store_key|dm_epoch_key|room_epoch_key|recovery_code|file_key_b64|file_key_hex|ed25519_id_sk|x25519_id_sk|device_ed25519_sk|device_enroll_token|socialReadToken|wrapped_master_seed|wrapped_device_seed|transfer_key|d1_key|domain_root_seed|domain_root_sk|wrapped_domain_root_seed|tenant_root_key|lan_auth_key|operator_ed25519_sk|operator_ed25519_seed|operator_cert|delegation_cert|operator_delegation_cert|tenant_grant_cert|access_pass_a1|access_pass_uri|array_access_pass_b64|hook_token)\"\\s*:\\s*\")[^\"]*(\")",
        RegexOption.IGNORE_CASE,
    )

    private val JSON_OBJECT_SECRET_REGEX = Regex(
        "(\"(?:operator_cert|delegation_cert|operator_delegation_cert|tenant_grant_cert)\"\\s*:\\s*)\\{[^{}]*\\}",
        RegexOption.IGNORE_CASE,
    )

    private val KV_SECRET_REGEX = Regex(
        "(\\b(?:auth_token|authToken|cluster_secret|clusterSecret|x-catlink-local-secret|local_bridge_secret|token_proof|token_proof_v2|sync_proof_v3|ticket|hmac|password|pair_code|pairCode|account_master_seed|master_seed|device_ed25519_seed|account_sync_key|local_store_key|dm_epoch_key|room_epoch_key|recovery_code|file_key_b64|file_key_hex|ed25519_id_sk|x25519_id_sk|device_ed25519_sk|device_enroll_token|socialReadToken|wrapped_master_seed|wrapped_device_seed|transfer_key|d1_key|domain_root_seed|domain_root_sk|wrapped_domain_root_seed|tenant_root_key|lan_auth_key|operator_ed25519_sk|operator_ed25519_seed|operator_cert|delegation_cert|operator_delegation_cert|tenant_grant_cert|access_pass_a1|access_pass_uri|array_access_pass_b64|hook_token)\\s*[=:]\\s*)([^\\s,;}\"'&]+)",
        RegexOption.IGNORE_CASE,
    )

    private val TENANT_HOOK_TOKEN_REGEX = Regex(
        "\\bthk_[0-9a-f]{16,64}\\b",
        RegexOption.IGNORE_CASE,
    )

    enum class TransportRouteDecision {
        LAN_HTTP,
        CLOUD_5G,
        NONE,
    }

    data class ViewportInsetsState(
        val safeTopDp: Int,
        val safeBottomDp: Int,
        val imeBottomDp: Int,
        val webViewBottomMarginPx: Int,
        val imeVisible: Boolean,
    )

    data class HeartbeatTiming(
        val pingIntervalMs: Long,
        val pongTimeoutMs: Long,
        val readIdleTimeoutMs: Int,
    )

    fun resolveCloud5gHeartbeatTiming(backgroundPowerSave: Boolean): HeartbeatTiming =
        if (backgroundPowerSave) {
            HeartbeatTiming(
                pingIntervalMs = CLOUD_5G_BACKGROUND_PING_INTERVAL_MS,
                pongTimeoutMs = CLOUD_5G_BACKGROUND_PONG_TIMEOUT_MS,
                readIdleTimeoutMs = CLOUD_5G_BACKGROUND_READ_IDLE_TIMEOUT_MS,
            )
        } else {
            HeartbeatTiming(
                pingIntervalMs = CLOUD_5G_FOREGROUND_PING_INTERVAL_MS,
                pongTimeoutMs = CLOUD_5G_FOREGROUND_PONG_TIMEOUT_MS,
                readIdleTimeoutMs = CLOUD_5G_FOREGROUND_READ_IDLE_TIMEOUT_MS,
            )
        }

    fun shouldShutdownOnTaskRemoved(backgroundKeepAlive: Boolean): Boolean = !backgroundKeepAlive

    fun shouldUseStickyService(backgroundKeepAlive: Boolean): Boolean = backgroundKeepAlive

    fun shouldUseRemoteMessagingFgsType(sdkInt: Int): Boolean = sdkInt >= 34

    fun shouldThrottleServiceStart(
        nowMs: Long,
        lastStartMs: Long,
        minIntervalMs: Long = 1000L,
    ): Boolean = lastStartMs > 0L && nowMs >= lastStartMs && (nowMs - lastStartMs) < minIntervalMs

    fun shouldPauseCloud5gForLan(
        hasWifiTransport: Boolean,
        lanWsConnected: Boolean,
    ): Boolean = hasWifiTransport && lanWsConnected

    fun isNetworkCompletelyOffline(
        hasWifiTransport: Boolean,
        hasCellularTransport: Boolean,
        activeNetworkHandle: Long,
    ): Boolean = !hasWifiTransport && !hasCellularTransport && activeNetworkHandle == 0L

    fun shouldIgnoreStaleNetworkLost(
        lostHandle: Long,
        newHandle: Long,
        prevActiveHandle: Long,
    ): Boolean = newHandle != 0L && newHandle == prevActiveHandle && lostHandle != newHandle

    fun shouldSuppressNativeNotificationInForeground(
        isAppForeground: Boolean,
        hasRealtimeListeners: Boolean,
        isScreenInteractive: Boolean = true,
        isKeyguardLocked: Boolean = false,
    ): Boolean = isAppForeground && hasRealtimeListeners && isScreenInteractive && !isKeyguardLocked

    fun computeReconnectBackoffMs(
        currentBackoffMs: Long,
        backgroundPowerSave: Boolean,
    ): Long {
        val safeCurrent = currentBackoffMs.coerceAtLeast(RECONNECT_BACKOFF_MIN_MS)
        val cap = if (backgroundPowerSave) {
            RECONNECT_BACKOFF_MAX_BACKGROUND_MS
        } else {
            RECONNECT_BACKOFF_MAX_FOREGROUND_MS
        }
        val doubled = if (safeCurrent > cap / 2L) cap else safeCurrent * 2L
        return doubled.coerceAtMost(cap)
    }

    fun shouldSkipBackgroundJsEvent(
        isAppForeground: Boolean,
        rawJson: String,
    ): Boolean {
        if (isAppForeground || rawJson.isBlank()) return false
        return BackgroundEventBuffer.classify(rawJson) != BackgroundEventDisposition.PASSTHROUGH
    }

    fun <T> prioritizePreferredEndpoint(
        endpoints: List<T>,
        preferredUrl: String?,
        urlSelector: (T) -> String,
    ): List<T> {
        val target = preferredUrl?.trim().orEmpty()
        if (target.isEmpty() || endpoints.size <= 1) return endpoints
        val matchIdx = endpoints.indexOfFirst { urlSelector(it).trim() == target }
        if (matchIdx <= 0) return endpoints
        val out = ArrayList<T>(endpoints.size)
        out.add(endpoints[matchIdx])
        for (i in endpoints.indices) {
            if (i != matchIdx) out.add(endpoints[i])
        }
        return out
    }

    fun isControlRealtimeEvent(eventType: String?): Boolean =
        eventType == "read_sync" ||
            eventType == "request_client_logs" ||
            eventType == "phone_diag_request" ||
            eventType == "adb_auth_request" ||
            eventType == "adb_revoked" ||
            eventType == "adb_session_updated"

    fun isLoopbackHost(host: String?): Boolean {
        val h = host?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return h == "127.0.0.1" || h == "localhost" || h == "::1" || h == "[::1]"
    }

    fun isLocalBridgeFileUrl(rawUrl: String?, localBridgePort: Int): Boolean {
        if (rawUrl.isNullOrBlank() || localBridgePort <= 0) return false
        return try {
            val uri = URI(rawUrl.trim())
            val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
            if (scheme != "http") return false
            if (uri.host != "127.0.0.1" || uri.port != localBridgePort) return false
            val path = uri.rawPath.orEmpty()
            (path.startsWith("/api/v1/files/") && path.length > "/api/v1/files/".length) ||
                (path.startsWith("/api/v1/bundles/") && path.length > "/api/v1/bundles/".length)
        } catch (_: Exception) {
            false
        }
    }

    fun extractSocialMediaBundleId(rawUrl: String?): String? {
        if (rawUrl.isNullOrBlank()) return null
        return try {
            val uri = URI(rawUrl.trim())
            val scheme = uri.scheme?.lowercase(Locale.ROOT).orEmpty()
            if (scheme != "https") return null
            val host = uri.host?.lowercase(Locale.ROOT).orEmpty()
            if (host != "appassets.androidplatform.net") return null
            if (uri.port != -1 && uri.port != 443) return null
            val rawPath = uri.rawPath.orEmpty()
            val prefix = "/social-media/"
            if (!rawPath.startsWith(prefix)) return null
            val seg = rawPath.substring(prefix.length)
            if (seg.isEmpty() || seg.contains('/') || seg.contains('\\') || seg.contains("..") || seg.contains('%')) {
                return null
            }
            if (!SOCIAL_MEDIA_BUNDLE_ID_REGEX.matches(seg)) return null
            seg
        } catch (_: Exception) {
            null
        }
    }

    fun isSocialMediaAssetUrl(rawUrl: String?): Boolean =
        extractSocialMediaBundleId(rawUrl) != null

    fun extractQueryToken(rawUrl: String?): String {
        if (rawUrl.isNullOrBlank()) return ""
        return try {
            val rawQuery = URI(rawUrl.trim()).rawQuery ?: return ""
            for (pair in rawQuery.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                if (eq <= 0) continue
                val key = URLDecoder.decode(pair.substring(0, eq), "UTF-8").trim()
                if (key.equals("token", ignoreCase = true)) {
                    return URLDecoder.decode(pair.substring(eq + 1), "UTF-8").trim()
                }
            }
            ""
        } catch (_: Exception) {
            ""
        }
    }

    fun stripTokenQueryParam(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        val hashIdx = trimmed.indexOf('#')
        val withoutFrag = if (hashIdx >= 0) trimmed.substring(0, hashIdx) else trimmed
        val frag = if (hashIdx >= 0) trimmed.substring(hashIdx) else ""
        val qIdx = withoutFrag.indexOf('?')
        if (qIdx < 0) return trimmed
        val base = withoutFrag.substring(0, qIdx)
        val rawQuery = withoutFrag.substring(qIdx + 1)
        val kept = rawQuery.split('&').filter { pair ->
            if (pair.isEmpty()) return@filter false
            val eq = pair.indexOf('=')
            val keyRaw = if (eq >= 0) pair.substring(0, eq) else pair
            val key = try {
                URLDecoder.decode(keyRaw, "UTF-8").trim()
            } catch (_: Exception) {
                keyRaw.trim()
            }
            !key.equals("token", ignoreCase = true)
        }
        return if (kept.isEmpty()) "$base$frag" else "$base?${kept.joinToString("&")}$frag"
    }

    fun resolveDownloadFileName(
        contentDisposition: String?,
        urlPath: String?,
        mimeType: String? = null,
    ): String {
        val rawCandidate = extractFilenameFromDisposition(contentDisposition)
            ?: extractFilenameFromUrlPath(urlPath)
            ?: "catlink_download"
        val cleaned = sanitizeFileName(rawCandidate).ifBlank { "catlink_download" }
        if (cleaned.contains('.')) return cleaned
        val ext = guessExtensionForMime(mimeType)
        return if (ext.isNotEmpty()) "$cleaned.$ext" else cleaned
    }

    private fun extractFilenameFromDisposition(cd: String?): String? {
        if (cd.isNullOrBlank()) return null
        val extMatch = Regex("filename\\*\\s*=\\s*(?:UTF-8''|utf-8'')?\"?([^;\"\\r\\n]+)\"?", RegexOption.IGNORE_CASE)
            .find(cd)
        if (extMatch != null) {
            val raw = extMatch.groupValues[1].trim()
            val decoded = try {
                URLDecoder.decode(raw.replace("+", "%2B"), "UTF-8")
            } catch (_: Exception) {
                raw
            }
            if (decoded.isNotBlank()) return decoded
        }
        val plainMatch = Regex("filename\\s*=\\s*(?:\"([^\"]+)\"|([^;\\r\\n]+))", RegexOption.IGNORE_CASE)
            .find(cd)
        if (plainMatch != null) {
            val raw = plainMatch.groupValues[1].ifBlank { plainMatch.groupValues[2] }.trim()
            if (raw.isNotBlank()) return raw
        }
        return null
    }

    private fun extractFilenameFromUrlPath(urlPath: String?): String? {
        if (urlPath.isNullOrBlank()) return null
        val seg = urlPath.substringBefore('?').substringBefore('#').trimEnd('/').substringAfterLast('/')
        if (seg.isBlank()) return null
        return try {
            URLDecoder.decode(seg.replace("+", "%2B"), "UTF-8").trim().ifBlank { null }
        } catch (_: Exception) {
            seg.trim().ifBlank { null }
        }
    }

    private fun sanitizeFileName(raw: String): String {
        val stripped = raw
            .replace('\\', '_')
            .replace('/', '_')
            .replace("..", "_")
            .replace(Regex("[\\u0000-\\u001F\\u007F:*?\"<>|]"), "_")
            .trim()
            .trim('.')
        return if (stripped.length > 120) stripped.take(120) else stripped
    }

    private fun guessExtensionForMime(mimeType: String?): String {
        val clean = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when (clean) {
            "image/jpeg", "image/jpg" -> "jpg"
            "image/png" -> "png"
            "image/webp" -> "webp"
            "image/gif" -> "gif"
            "application/pdf" -> "pdf"
            "text/plain" -> "txt"
            "application/zip" -> "zip"
            "audio/mpeg" -> "mp3"
            "audio/mp4", "audio/m4a" -> "m4a"
            "audio/ogg" -> "ogg"
            "video/mp4" -> "mp4"
            else -> ""
        }
    }

    fun isSupportedPairingUri(raw: String?): Boolean {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return false
        if (trimmed.any { it == '\r' || it == '\n' || it == '\u0000' }) return false
        return PAIRING_URI_REGEX.matches(trimmed)
    }

    fun isValidSoundStyle(raw: String?): Boolean {
        val clean = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return clean in VALID_SOUND_STYLES
    }

    fun normalizeSoundStyle(raw: String?): String {
        val clean = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return if (clean in VALID_SOUND_STYLES) clean else DEFAULT_SOUND_STYLE
    }

    fun channelIdForSoundStyle(style: String?): String = when (normalizeSoundStyle(style)) {
        SOUND_STYLE_BUBBLE -> CHANNEL_MESSAGES_BUBBLE
        SOUND_STYLE_CHIME -> CHANNEL_MESSAGES_CHIME
        SOUND_STYLE_SYSTEM -> CHANNEL_MESSAGES_SYSTEM
        else -> CHANNEL_MESSAGES_CLASSIC
    }

    /**
     * Build a release-stable resource-name URI (`android.resource://<pkg>/raw/<name>`)
     * instead of embedding compile-time integer R.raw.* IDs that can drift across builds
     * and leave existing Android 8+ NotificationChannels permanently silent.
     */
    fun buildRawResourceSoundUriString(packageName: String, rawName: String): String {
        val cleanPkg = packageName.trim()
        val cleanRaw = rawName.trim()
        if (cleanPkg.isEmpty() || cleanRaw.isEmpty()) return ""
        return "android.resource://$cleanPkg/raw/$cleanRaw"
    }

    fun normalizeNotificationEntityId(
        targetEntity: String?,
        fallbackMetaEntity: String? = null,
    ): String {
        val primary = targetEntity?.trim().orEmpty()
        val candidate = primary.ifEmpty { fallbackMetaEntity?.trim().orEmpty() }
        return if (candidate == "P_owner") "owner:inbox" else candidate
    }

    /**
     * Returns true when system notification audio is currently silenced via silent/vibrate
     * ringer mode, muted/zero notification stream, or active Do Not Disturb (unless the
     * active notification channel is explicitly allowed to bypass DND).
     *
     * Constants match Android SDK values:
     * - AudioManager: RINGER_MODE_SILENT=0, RINGER_MODE_VIBRATE=1, RINGER_MODE_NORMAL=2
     * - NotificationManager: INTERRUPTION_FILTER_ALL=1, PRIORITY=2, NONE=3, ALARMS=4
     */
    fun isSystemNotificationAudioSilenced(
        ringerMode: Int,
        notifStreamVolume: Int,
        notifStreamMuted: Boolean,
        interruptionFilter: Int = 1,
        channelCanBypassDnd: Boolean = false,
    ): Boolean {
        if (ringerMode == 0 || ringerMode == 1) return true
        if (notifStreamMuted) return true
        if (notifStreamVolume == 0) return true
        if (interruptionFilter == 3 || interruptionFilter == 4) return true
        if (interruptionFilter == 2 && !channelCanBypassDnd) return true
        return false
    }

    fun computeViewportInsets(
        sysTopPx: Int,
        sysBottomPx: Int,
        imeBottomPx: Int,
        imeReportedVisible: Boolean,
        density: Float,
    ): ViewportInsetsState {
        val safeDensity = if (density.isFinite() && density > 0f) density.toDouble() else 1.0
        val clampedSysTop = maxOf(0, sysTopPx)
        val clampedSysBottom = maxOf(0, sysBottomPx)
        val clampedImeBottom = maxOf(0, imeBottomPx)
        val imeVisible = imeReportedVisible && clampedImeBottom > 0

        val safeTopDp = ceil(clampedSysTop / safeDensity).toInt()
        val navBarDp = ceil(clampedSysBottom / safeDensity).toInt()
        val imeDp = if (imeVisible) ceil(clampedImeBottom / safeDensity).toInt() else 0

        return ViewportInsetsState(
            safeTopDp = safeTopDp,
            safeBottomDp = if (imeVisible) 0 else navBarDp,
            imeBottomDp = imeDp,
            webViewBottomMarginPx = if (imeVisible) clampedImeBottom else 0,
            imeVisible = imeVisible,
        )
    }

    fun extractFileThumbUploadId(method: String, pathOnly: String): String? {
        if (!method.equals("PUT", ignoreCase = true)) return null
        if (pathOnly.contains("..") || pathOnly.contains('\\')) return null
        val match = THUMB_PUT_PATH_REGEX.matchEntire(pathOnly) ?: return null
        return match.groupValues[1].ifBlank { null }
    }

    fun isThumbUploadAllowed(
        method: String,
        pathOnly: String,
        contentLength: Long,
        isJsonContent: Boolean = false,
    ): Boolean {
        if (extractFileThumbUploadId(method, pathOnly) == null) return false
        val maxAllowed = if (isJsonContent) MAX_THUMB_JSON_BODY_BYTES else MAX_THUMB_UPLOAD_BYTES
        return contentLength in 1L..maxAllowed
    }

    fun buildThumbRpcPayloadJson(
        rawBytes: ByteArray,
        contentTypeHeader: String,
        explicitMimeHeader: String = "",
    ): String? {
        if (rawBytes.isEmpty()) return null
        val isJson = contentTypeHeader.lowercase(Locale.ROOT).contains("application/json")
        if (isJson) {
            if (rawBytes.size.toLong() > MAX_THUMB_JSON_BODY_BYTES) return null
            return String(rawBytes, Charsets.UTF_8)
        }
        if (rawBytes.size.toLong() > MAX_THUMB_UPLOAD_BYTES) return null
        val mime = explicitMimeHeader.trim()
            .ifBlank { contentTypeHeader.substringBefore(';').trim() }
            .ifBlank { "image/webp" }
        return JSONObject()
            .put("data_b64", Base64.getEncoder().encodeToString(rawBytes))
            .put("mime_type", mime)
            .toString()
    }

    fun normalizeFileVariant(query: Map<String, String>): String? {
        val raw = query["variant"]?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return if (raw == "thumb") "thumb" else null
    }

    fun buildExportBundleRequestBody(
        nodeId: String,
        receiverPeer: String,
        query: Map<String, String>,
        inlineMaxBytes: Int,
    ): JSONObject {
        val reqBody = JSONObject()
            .put("node_id", nodeId)
            .put("receiver_peer", receiverPeer)
            .put("inline_max_bytes", inlineMaxBytes)
        if (normalizeFileVariant(query) == "thumb") {
            reqBody.put("variant", "thumb")
        }
        return reqBody
    }

    fun buildExportBundleRpcQuery(query: Map<String, String>): Map<String, String> =
        if (normalizeFileVariant(query) == "thumb") mapOf("variant" to "thumb") else emptyMap()

    fun shouldSkipLanWebSocket(
        hasWifiTransport: Boolean,
        hasCellularTransport: Boolean,
        hasCloud5gConfigured: Boolean = true,
    ): Boolean = hasCloud5gConfigured && !hasWifiTransport && hasCellularTransport

    private val IPV4_LITERAL_REGEX = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$")

    private fun parseIpv4Slash24Prefix(rawIp: String?): String? {
        val clean = rawIp?.trim().orEmpty()
        val m = IPV4_LITERAL_REGEX.matchEntire(clean) ?: return null
        val a = m.groupValues[1].toIntOrNull() ?: return null
        val b = m.groupValues[2].toIntOrNull() ?: return null
        val c = m.groupValues[3].toIntOrNull() ?: return null
        val d = m.groupValues[4].toIntOrNull() ?: return null
        if (a !in 0..255 || b !in 0..255 || c !in 0..255 || d !in 0..255) return null
        if (a == 127 || (a == 169 && b == 254)) return null
        return "$a.$b.$c"
    }

    private fun extractIpv4HostFromUrl(rawUrl: String?): String? {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return try {
            val host = URI(trimmed).host?.trim().orEmpty()
            if (IPV4_LITERAL_REGEX.matches(host)) host else null
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Detects when the phone is connected to an external/hotspot/campus/office Wi-Fi whose IPv4 `/24`
     * prefix (e.g. `203.0.114.x` or `198.51.101.x`) shares zero overlap with any configured home LAN
     * IPv4 endpoints (e.g. `203.0.113.x` or `198.51.100.x`). Returns false conservatively if local
     * IPs are unavailable or any configured HTTP endpoint uses a domain name rather than a literal
     * IPv4 address.
     */
    fun isForeignWifiSubnet(
        localWifiIpv4s: Collection<String>,
        httpEndpointUrls: Collection<String>,
    ): Boolean {
        val localPrefixes = localWifiIpv4s.mapNotNull { parseIpv4Slash24Prefix(it) }.toSet()
        if (localPrefixes.isEmpty() || httpEndpointUrls.isEmpty()) return false
        var sawLiteralIpv4 = false
        for (url in httpEndpointUrls) {
            val hostIp = extractIpv4HostFromUrl(url) ?: return false
            val prefix = parseIpv4Slash24Prefix(hostIp) ?: return false
            sawLiteralIpv4 = true
            if (prefix in localPrefixes) return false
        }
        return sawLiteralIpv4
    }

    fun shouldThrottleForeignLanProbe(
        hasWifiTransport: Boolean,
        lanLikelyUnreachable: Boolean,
        hasCloud5gConfigured: Boolean,
    ): Boolean = hasWifiTransport && lanLikelyUnreachable && hasCloud5gConfigured

    fun shouldPostServiceStatusUpdate(previousText: String?, nextText: String): Boolean {
        val next = nextText.trim()
        if (next.isEmpty()) return false
        return previousText?.trim() != next
    }

    /**
     * Determines whether a failed LAN HTTP request may safely failover to the 5G cloud-array
     * transport without risking duplicate server-side execution of non-idempotent mutations.
     *
     * Idempotent reads (`GET`/`HEAD`/`OPTIONS`) are always safe before response headers are sent.
     * Mutations (`POST`/`PUT`/`PATCH`/`DELETE`) may failover ONLY if zero request-body bytes have
     * been written to the upstream socket AND the failure occurred before reaching the server
     * (connect / route / DNS / TLS handshake failure, not an upstream read timeout or mid-response EOF).
     */
    fun isSafeToFailoverAfterLanError(
        method: String,
        upstreamWriteStarted: Boolean,
        error: Throwable,
    ): Boolean {
        val upper = method.trim().uppercase(Locale.ROOT)
        if (upper == "GET" || upper == "HEAD" || upper == "OPTIONS") {
            return true
        }
        if (upstreamWriteStarted) {
            return false
        }
        var cur: Throwable? = error
        var depth = 0
        val visited = ArrayList<Throwable>(8)
        while (cur != null && depth < 8) {
            if (visited.any { it === cur }) break
            visited.add(cur)
            if (cur is java.net.ConnectException ||
                cur is java.net.NoRouteToHostException ||
                cur is java.net.UnknownHostException ||
                cur is javax.net.ssl.SSLHandshakeException
            ) {
                return true
            }
            val msg = cur.message?.lowercase(Locale.ROOT).orEmpty()
            if (cur is java.net.SocketTimeoutException &&
                (msg.contains("connect") || msg.contains("failed to connect"))
            ) {
                return true
            }
            if (msg.contains("failed to connect") ||
                msg.contains("network is unreachable") ||
                msg.contains("ehostunreach") ||
                msg.contains("host is unreachable") ||
                msg.contains("enetunreach")
            ) {
                return true
            }
            cur = cur.cause
            depth++
        }
        return false
    }

    fun isTimeoutExceptionChain(error: Throwable?): Boolean {
        var cur: Throwable? = error
        var depth = 0
        val visited = ArrayList<Throwable>(8)
        while (cur != null && depth < 8) {
            if (visited.any { it === cur }) break
            visited.add(cur)
            if (cur is java.net.SocketTimeoutException || cur is java.util.concurrent.TimeoutException) {
                return true
            }
            cur = cur.cause
            depth++
        }
        return false
    }

    /**
     * Computes a bounded per-request OkHttp read timeout for direct LAN proxy calls so a frozen
     * local desktop gateway (TCP accepts, 0 HTTP bytes returned) fails over or errors out in
     * ~25s instead of hanging for 300s.
     */
    fun computeLanRequestReadTimeoutMs(
        method: String,
        pathOnly: String,
        contentLength: Long = 0L,
        expectedBytesHint: Long = 0L,
    ): Long {
        val upper = method.trim().uppercase(Locale.ROOT)
        val cleanPath = pathOnly.trim()
        val mib = 1024L * 1024L
        if (upper == "POST" && cleanPath.startsWith("/api/v1/files/uploads/") && cleanPath.endsWith("/complete")) {
            return 120_000L
        }
        if (upper == "POST" && cleanPath.endsWith("/adb/respond")) {
            return 50_000L
        }
        val isUpload = (upper == "POST" && (cleanPath == "/api/v1/files/upload" || cleanPath == "/api/v1/uploads")) ||
            (upper == "PUT" && cleanPath.startsWith("/api/v1/files/uploads/") && cleanPath.contains("/parts/"))
        if (isUpload) {
            val sz = contentLength.coerceAtLeast(0L)
            return when {
                sz <= 4L * mib -> 25_000L
                sz <= 16L * mib -> 45_000L
                else -> 90_000L
            }
        }
        val isFileDownload = (upper == "GET" || upper == "HEAD") && cleanPath.startsWith("/api/v1/files/")
        if (isFileDownload) {
            val hint = expectedBytesHint.coerceAtLeast(0L)
            return when {
                hint in 1L..(4L * mib) -> 25_000L
                hint in 1L..(16L * mib) -> 45_000L
                else -> 60_000L
            }
        }
        return 25_000L
    }

    fun shouldPauseWebViewOnPause(isPickingExternalFile: Boolean): Boolean = !isPickingExternalFile

    fun <T> normalizeFileChooserUris(uris: List<T>?): List<T>? =
        if (uris.isNullOrEmpty()) null else uris

    fun selectBridgeRoute(
        hasWifiTransport: Boolean,
        hasCellularTransport: Boolean,
        lanWsConnected: Boolean,
        cloud5gConnected: Boolean,
        hasHttpEndpoints: Boolean,
        hasCloudRpcEndpoints: Boolean,
        lanLikelyUnreachable: Boolean = false,
    ): TransportRouteDecision {
        // Without Wi-Fi, route directly to cloud 5G endpoints whenever available
        if (!hasWifiTransport && hasCloudRpcEndpoints) {
            return TransportRouteDecision.CLOUD_5G
        }
        // On Wi-Fi with LAN WebSocket online, prefer direct LAN HTTP
        if (hasWifiTransport && lanWsConnected && hasHttpEndpoints) {
            return TransportRouteDecision.LAN_HTTP
        }
        // When LAN is offline but 5G cloud tunnel is online, route via 5G
        if (!lanWsConnected && cloud5gConnected && hasCloudRpcEndpoints) {
            return TransportRouteDecision.CLOUD_5G
        }
        // On external/campus Wi-Fi where home LAN is confirmed/subnetwork-unreachable,
        // wait for or route via cloud 5G immediately instead of stalling 3.5s on a blackhole LAN IP
        if (hasWifiTransport && !lanWsConnected && lanLikelyUnreachable && hasCloudRpcEndpoints) {
            return TransportRouteDecision.CLOUD_5G
        }
        // Fallback while connecting on Wi-Fi or non-cellular networks
        if (hasHttpEndpoints && !shouldSkipLanWebSocket(hasWifiTransport, hasCellularTransport, hasCloudRpcEndpoints)) {
            return TransportRouteDecision.LAN_HTTP
        }
        if (hasCloudRpcEndpoints) {
            return TransportRouteDecision.CLOUD_5G
        }
        if (hasHttpEndpoints) {
            return TransportRouteDecision.LAN_HTTP
        }
        return TransportRouteDecision.NONE
    }

    fun redactSensitiveText(raw: String?, preserveNewlines: Boolean = false): String {
        if (raw.isNullOrEmpty()) return ""
        var s = PAIRING_URI_SECRET_REGEX.replace(raw, "catlink://[REDACTED]")
        s = RECOVERY_CODE_REGEX.replace(s, "[REDACTED_RECOVERY_CODE]")
        s = BEARER_TOKEN_REGEX.replace(s, "Bearer [REDACTED]")
        s = QUERY_SECRET_REGEX.replace(s) { m -> "${m.groupValues[1]}[REDACTED]" }
        s = JSON_SECRET_REGEX.replace(s) { m -> "${m.groupValues[1]}[REDACTED]${m.groupValues[2]}" }
        s = JSON_OBJECT_SECRET_REGEX.replace(s) { m -> "${m.groupValues[1]}\"[REDACTED]\"" }
        s = KV_SECRET_REGEX.replace(s) { m -> "${m.groupValues[1]}[REDACTED]" }
        s = TENANT_HOOK_TOKEN_REGEX.replace(s, "[REDACTED_HOOK_TOKEN]")
        if (!preserveNewlines) {
            s = s.replace('\r', ' ')
                .replace('\n', ' ')
                .replace('\u0000', ' ')
                .trim()
            if (s.length > MAX_DIAG_LINE_LEN) {
                s = s.substring(0, MAX_DIAG_LINE_LEN - 3) + "..."
            }
        } else {
            s = s.replace('\u0000', ' ')
        }
        return s
    }

    fun truncateUtf8Tail(
        bytes: ByteArray,
        maxBytes: Int = DIAG_LOG_MAX_BYTES,
        keepTailBytes: Int = DIAG_LOG_KEEP_BYTES,
    ): ByteArray {
        if (maxBytes <= 0) return ByteArray(0)
        if (bytes.size <= maxBytes) return bytes
        val targetKeep = keepTailBytes.coerceIn(1, maxBytes)
        var start = (bytes.size - targetKeep).coerceAtLeast(0)
        // Advance past any UTF-8 continuation byte (10xxxxxx) so we never split a multi-byte character
        while (start < bytes.size && (bytes[start].toInt() and 0xC0) == 0x80) {
            start++
        }
        // Align to the next newline within a small lookahead window for clean log lines
        val maxLookahead = minOf(bytes.size, start + 512)
        var newlineIdx = -1
        for (i in start until maxLookahead) {
            if (bytes[i] == '\n'.code.toByte()) {
                newlineIdx = i
                break
            }
        }
        if (newlineIdx >= start && newlineIdx + 1 < bytes.size && (bytes.size - (newlineIdx + 1)) >= targetKeep / 2) {
            start = newlineIdx + 1
        }
        return if (start >= bytes.size) ByteArray(0) else bytes.copyOfRange(start, bytes.size)
    }

    fun truncateUtf8Head(text: String, maxBytes: Int = CRASH_LOG_MAX_BYTES): String {
        if (maxBytes <= 0 || text.isEmpty()) return ""
        val bytes = text.toByteArray(Charsets.UTF_8)
        if (bytes.size <= maxBytes) return text
        val suffix = "\n...(truncated)"
        val suffixBytes = suffix.toByteArray(Charsets.UTF_8)
        val budget = maxBytes - suffixBytes.size
        if (budget <= 0) {
            var end = maxBytes
            if (end < bytes.size && (bytes[end].toInt() and 0xC0) == 0x80) {
                while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) {
                    end--
                }
            }
            return String(bytes, 0, end, Charsets.UTF_8)
        }
        var end = budget
        if (end < bytes.size && (bytes[end].toInt() and 0xC0) == 0x80) {
            while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) {
                end--
            }
        }
        return String(bytes, 0, end, Charsets.UTF_8) + suffix
    }

    fun buildDiagnosticReportJson(
        deviceId: String,
        appVersion: String,
        versionCode: Int,
        sdkInt: Int,
        model: String,
        reason: String,
        hasPendingCrash: Boolean,
        crashTrace: String,
        logs: String,
        maxReportBytes: Int = DIAG_REPORT_MAX_BYTES,
    ): String {
        val cleanReason = redactSensitiveText(reason, preserveNewlines = false).ifBlank { "manual" }
        var cleanCrash = truncateUtf8Head(
            redactSensitiveText(crashTrace, preserveNewlines = true),
            CRASH_LOG_MAX_BYTES,
        )
        val rawRedactedLogs = redactSensitiveText(logs, preserveNewlines = true).toByteArray(Charsets.UTF_8)
        var cleanLogs = String(
            truncateUtf8Tail(rawRedactedLogs, DIAG_LOG_MAX_BYTES, DIAG_LOG_MAX_BYTES),
            Charsets.UTF_8,
        )

        fun render(crashVal: String, logsVal: String): String = JSONObject()
            .put("device_id", deviceId)
            .put("platform", "android")
            .put("app_version", appVersion)
            .put("version_code", versionCode)
            .put("sdk", sdkInt)
            .put("model", model)
            .put("reason", cleanReason)
            .put("has_pending_crash", hasPendingCrash)
            .put("crash_trace", crashVal)
            .put("logs", logsVal)
            .toString()

        var rendered = render(cleanCrash, cleanLogs)
        var renderedSize = rendered.toByteArray(Charsets.UTF_8).size
        var attempts = 0
        while (renderedSize > maxReportBytes && attempts < 10) {
            val overflow = renderedSize - maxReportBytes
            if (cleanLogs.isNotEmpty()) {
                val logBytes = cleanLogs.toByteArray(Charsets.UTF_8)
                val nextBudget = (logBytes.size - overflow - 1024).coerceAtLeast(0)
                cleanLogs = if (nextBudget == 0) {
                    ""
                } else {
                    String(truncateUtf8Tail(logBytes, nextBudget, nextBudget), Charsets.UTF_8)
                }
            } else if (cleanCrash.isNotEmpty()) {
                val crashBytes = cleanCrash.toByteArray(Charsets.UTF_8)
                val nextBudget = (crashBytes.size - overflow - 512).coerceAtLeast(0)
                cleanCrash = if (nextBudget == 0) "" else truncateUtf8Head(cleanCrash, nextBudget)
            } else {
                break
            }
            rendered = render(cleanCrash, cleanLogs)
            renderedSize = rendered.toByteArray(Charsets.UTF_8).size
            attempts++
        }
        return rendered
    }
}
