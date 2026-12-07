package io.github.jurybu.catlink.remote

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.RelayPushService
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Bidirectional UTF-8 clipboard & control-plane helper talking strictly over CatLink's local
 * loopback proxy (127.0.0.1:$localBridgePort), transparently working over both LAN and 5G 443.
 *
 * All Android ClipboardManager accesses are marshaled safely onto the main Looper thread, and
 * extra Bridge session IDs created during auto-PIN pairing are tracked and stopped cleanly on exit.
 */
class RemoteClipboardBridge(
    private val context: Context,
    private val authTokenProvider: () -> String,
    private val deviceId: String,
) {
    data class PinConfirmResult(
        val accepted: Boolean,
        val createdSessionId: String? = null,
    )

    data class InputFocusResult(
        val editable: Boolean?,
        val cursorKind: String?,
        val pointerInFocusRect: Boolean? = null,
        val pointEditable: Boolean? = null,
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(12, TimeUnit.SECONDS)
        .build()

    // Dedicated lightweight probe client sharing the same Dispatcher and ConnectionPool
    // Sized for Bridge 90s idle cold-restart and 5G TCP 443 round-trip latency
    private val fastProbeHttp = http.newBuilder()
        .connectTimeout(600, TimeUnit.MILLISECONDS)
        .readTimeout(1500, TimeUnit.MILLISECONDS)
        .writeTimeout(600, TimeUnit.MILLISECONDS)
        .callTimeout(2200, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    private var lastSyncedSha: String = ""

    private val extraSessionIds = Collections.synchronizedSet(LinkedHashSet<String>())

    private fun localBaseUrl(): String? {
        val port = RelayPushService.localBridgePort
        return if (port > 0) "http://127.0.0.1:$port" else null
    }

    fun readPhoneClipboardText(): String {
        val readAction: () -> String = {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                val clip = cm?.primaryClip
                if (clip != null && clip.itemCount > 0) {
                    clip.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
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
        val ref = AtomicReference("")
        val latch = CountDownLatch(1)
        mainHandler.post {
            try {
                ref.set(readAction())
            } finally {
                latch.countDown()
            }
        }
        try {
            latch.await(1500L, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        return ref.get().orEmpty()
    }

    fun writePhoneClipboardText(text: String): Boolean {
        if (text.isEmpty()) return false
        val sha = sha256Hex(text)
        if (sha == lastSyncedSha) return false
        lastSyncedSha = sha
        val writeAction = Runnable {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("CatLink Remote", text))
            } catch (_: Exception) {
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            writeAction.run()
        } else {
            mainHandler.post(writeAction)
        }
        return true
    }

    /**
     * Handles real-time `remote_clipboard` push events directly from RelayPushService (zero polling delay).
     */
    fun applyRealtimeHostClipboard(text: String, originDeviceId: String): Boolean {
        if (text.isEmpty() || originDeviceId == deviceId) return false
        return writePhoneClipboardText(text)
    }

    fun pushPhoneClipboardToPc(forceText: String? = null): Boolean {
        val text = forceText ?: readPhoneClipboardText()
        if (text.isEmpty() || text.toByteArray(Charsets.UTF_8).size > 256 * 1024) return false
        val sha = sha256Hex(text)
        if (forceText == null && sha == lastSyncedSha) return true
        val base = localBaseUrl() ?: return false
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return false
        return try {
            val payload = JSONObject()
                .put("text", text)
                .put("sha256", sha)
                .put("origin_device_id", deviceId)
                .toString()
            val req = Request.Builder()
                .url("$base/api/v1/remote/clipboard")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp ->
                if (resp.isSuccessful) {
                    lastSyncedSha = sha
                    true
                } else {
                    false
                }
            }
        } catch (e: Exception) {
            CatLinkDiagLogger.log("WARN", "RemoteClip", "pushPhoneClipboard failed: ${e.message}")
            false
        }
    }

    /**
     * Pulls host clipboard and writes to Android clipboard ONLY when content genuinely changed.
     * Returns newly synced text, or null if unchanged/empty/self-originated.
     */
    fun pullPcClipboardToPhone(): String? {
        val base = localBaseUrl() ?: return null
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return null
        return try {
            val req = Request.Builder()
                .url("$base/api/v1/remote/clipboard")
                .header("Authorization", "Bearer $token")
                .get()
                .build()
            http.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val body = resp.body?.string().orEmpty()
                val root = JSONObject(body)
                val data = root.optJSONObject("data") ?: root
                val text = data.optString("text", "")
                val origin = data.optString("origin_device_id", "")
                if (text.isNotEmpty() && origin != deviceId) {
                    if (writePhoneClipboardText(text)) text else null
                } else {
                    null
                }
            }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Submits a generated 4-digit pairing PIN via CatLink Bridge's session/prepare endpoint.
     * Strictly checks JSON `data.pairing.auto_paired == true || data.pairing.paired == true`
     * (Bridge returns HTTP 200 even when Apollo has not yet registered the pairing request),
     * and records any created session_id so it is cleanly released when the remote session closes.
     */
    fun confirmPinViaBridge(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        pin: String,
        clientUuid: String,
        clientName: String,
    ): PinConfirmResult {
        val base = localBaseUrl() ?: return PinConfirmResult(false)
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return PinConfirmResult(false)
        return try {
            val body = JSONObject()
                .put("device_id", spec.deviceId)
                .put("display_mode", spec.displayMode.wireValue)
                .put("width", spec.width)
                .put("height", spec.height)
                .put("fps", spec.fps)
                .put("bitrate_kbps", spec.effectiveBitrateKbps())
                .put("client_uuid", clientUuid)
                .put("client_name", clientName)
                .put("pin", pin)
                // Always pass transport="lan" for PIN submission so Bridge never spawns redundant 443 host tunnels
                .put("transport", "lan")
                .toString()
            val req = Request.Builder()
                .url("$base/api/v1/remote/session/prepare")
                .header("Authorization", "Bearer $token")
                .post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    CatLinkDiagLogger.log("WARN", "RemotePair", "Bridge PIN confirm HTTP ${resp.code}")
                    return PinConfirmResult(false)
                }
                val root = JSONObject(raw)
                val data = root.optJSONObject("data") ?: root
                val createdSid = data.optString("session_id", "").trim().takeIf { it.isNotEmpty() }
                val pairingObj = data.optJSONObject("pairing")
                val accepted = pairingObj?.optBoolean("auto_paired", false) == true ||
                    pairingObj?.optBoolean("paired", false) == true ||
                    data.optBoolean("pin_accepted", false)
                // Immediately release ephemeral PIN-submission session slot so retries never hit
                // MAX_ACTIVE_SESSIONS and evict the active 443 host tunnel (immediate=false keeps Apollo up)
                if (createdSid != null && createdSid != spec.sessionId) {
                    stopSingleSessionQuietly(base, token, createdSid, immediate = false)
                }
                CatLinkDiagLogger.log("INFO", "RemotePair", "Bridge PIN confirm HTTP 200 accepted=$accepted")
                PinConfirmResult(accepted = accepted, createdSessionId = createdSid)
            }
        } catch (e: Exception) {
            CatLinkDiagLogger.log("WARN", "RemotePair", "Bridge PIN confirm failed: ${e.message}")
            PinConfirmResult(false)
        }
    }

    /**
     * Requests a fresh single-use Stage 4 relay ticket + matching host tunnel node when reconnecting
     * a 5G 443 remote session after backgrounding, bitrate raise, or transient drop.
     * Deliberately omits stale `relay_node_id` so Bridge picks the healthiest active node, and
     * strictly validates `relay_tunnel.spawned == true`.
     */
    fun prepareFreshRelaySession(spec: RemoteSessionConfig.SessionLaunchSpec): RemoteSessionConfig.SessionLaunchSpec? {
        val base = localBaseUrl() ?: return null
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return null
        return try {
            val bodyObj = JSONObject()
                .put("device_id", spec.deviceId)
                .put("display_mode", spec.displayMode.wireValue)
                .put("width", spec.width)
                .put("height", spec.height)
                .put("fps", spec.fps)
                .put("bitrate_kbps", spec.effectiveBitrateKbps())
                .put("transport", "relay")
            val req = Request.Builder()
                .url("$base/api/v1/remote/session/prepare")
                .header("Authorization", "Bearer $token")
                .post(bodyObj.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                if (!resp.isSuccessful) {
                    CatLinkDiagLogger.log("WARN", "RemoteTunnel", "prepareFreshRelaySession HTTP ${resp.code}")
                    return null
                }
                val root = JSONObject(raw)
                val data = root.optJSONObject("data") ?: root
                val newSid = data.optString("session_id", "").trim()
                val newTicket = data.optString("ticket", "").trim()
                val relayTunnelObj = data.optJSONObject("relay_tunnel")
                val spawned = relayTunnelObj?.optBoolean("spawned", false) == true
                if (!spawned) {
                    val reason = relayTunnelObj?.optString("reason", "spawn_failed").orEmpty()
                    CatLinkDiagLogger.log("WARN", "RemoteTunnel", "prepareFreshRelaySession host tunnel not spawned: $reason")
                    if (newSid.isNotEmpty() && newSid != spec.sessionId) {
                        stopSingleSessionQuietly(base, token, newSid, immediate = false)
                    }
                    return null
                }
                if (newSid.isNotEmpty() && newSid != spec.sessionId) {
                    extraSessionIds.add(newSid)
                }
                val preferredNodeId = relayTunnelObj?.optString("node_id", "")?.trim().orEmpty()
                val endpoints = data.optJSONObject("endpoints")
                val relayObj = endpoints?.optJSONObject("relay")
                val defaultSni = relayObj?.optString("sni", "")?.trim().orEmpty()
                val nodes = relayObj?.optJSONArray("nodes")

                var chosenHost = ""
                var chosenPort = 443
                var chosenSni = defaultSni.ifEmpty { spec.relaySni }
                var chosenPin = ""
                var chosenNodeId = preferredNodeId

                if (nodes != null && nodes.length() > 0) {
                    var picked: JSONObject? = null
                    if (preferredNodeId.isNotEmpty()) {
                        for (i in 0 until nodes.length()) {
                            val item = nodes.optJSONObject(i) ?: continue
                            if (item.optString("node_id", "").trim() == preferredNodeId) {
                                picked = item
                                break
                            }
                        }
                    }
                    if (picked == null && preferredNodeId.isEmpty()) {
                        for (i in 0 until nodes.length()) {
                            val item = nodes.optJSONObject(i) ?: continue
                            if (item.optString("cert_sha256", "").trim().length == 64) {
                                picked = item
                                break
                            }
                        }
                    }
                    if (picked != null) {
                        chosenHost = picked.optString("host", "").trim()
                        chosenPort = picked.optInt("port", 443).coerceIn(1, 65535)
                        chosenSni = picked.optString("sni", chosenSni).trim().ifEmpty { chosenSni }
                        chosenPin = picked.optString("cert_sha256", "").trim().lowercase()
                        chosenNodeId = picked.optString("node_id", chosenNodeId).trim().ifEmpty { chosenNodeId }
                    }
                }
                if (newTicket.isEmpty() || chosenHost.isEmpty() || chosenPin.length != 64) {
                    CatLinkDiagLogger.log("WARN", "RemoteTunnel", "prepareFreshRelaySession missing matched node/pin")
                    if (newSid.isNotEmpty() && newSid != spec.sessionId) {
                        extraSessionIds.remove(newSid)
                        stopSingleSessionQuietly(base, token, newSid, immediate = false)
                    }
                    return null
                }
                spec.copy(
                    sessionId = newSid.ifEmpty { spec.sessionId },
                    ticket = newTicket,
                    relayHost = chosenHost,
                    relayPort = chosenPort,
                    relaySni = chosenSni,
                    relayCertSha256 = chosenPin,
                    relayNodeId = chosenNodeId,
                )
            }
        } catch (e: Exception) {
            CatLinkDiagLogger.log("WARN", "RemoteTunnel", "prepareFreshRelaySession failed: ${e.message}")
            null
        }
    }

    fun trackSessionId(sessionId: String) {
        val clean = sessionId.trim()
        if (clean.isNotEmpty()) {
            extraSessionIds.add(clean)
        }
    }

    fun stopSessionQuietly(sessionId: String, immediate: Boolean = false) {
        val clean = sessionId.trim()
        if (clean.isEmpty()) return
        val base = localBaseUrl()
        val token = authTokenProvider().trim()
        if (base == null || token.isEmpty()) {
            extraSessionIds.add(clean)
            return
        }
        val ok = stopSingleSessionQuietly(base, token, sessionId = clean, immediate = immediate)
        if (ok) {
            extraSessionIds.remove(clean)
        } else {
            extraSessionIds.add(clean)
        }
    }

    fun notifyAllSessionsStopped(primarySessionId: String, immediate: Boolean = false) {
        val snapshotExtra = synchronized(extraSessionIds) {
            val copy = extraSessionIds.toList()
            extraSessionIds.clear()
            copy
        }
        val base = localBaseUrl() ?: return
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return

        val targets = resolveStopSessionTargets(
            primarySessionId = primarySessionId,
            extraSessionIds = snapshotExtra,
            immediate = immediate,
        )
        for (sid in targets) {
            stopSingleSessionQuietly(base, token, sessionId = sid, immediate = immediate)
        }
    }

    private fun stopSingleSessionQuietly(
        base: String,
        token: String,
        sessionId: String?,
        immediate: Boolean,
    ): Boolean {
        return try {
            val payload = buildStopSessionPayload(sessionId = sessionId, immediate = immediate)
            val req = Request.Builder()
                .url("$base/api/v1/remote/session/stop")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            http.newCall(req).execute().use { resp -> resp.isSuccessful }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Non-blocking lightweight active-session heartbeat sent while the remote session is connected
     * in the foreground. Failures or 404 responses on older hosts are silently ignored.
     */
    fun sendRemoteHeartbeat(hostId: String, sessionId: String) {
        val base = localBaseUrl() ?: return
        val token = authTokenProvider().trim()
        if (token.isEmpty()) return
        val payload = buildRemoteHeartbeatPayload(hostId, sessionId) ?: return
        try {
            val req = Request.Builder()
                .url("$base/api/v1/remote/signal")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            fastProbeHttp.newCall(req).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    // Best-effort heartbeat; silently ignore transient failures
                }

                override fun onResponse(call: Call, response: Response) {
                    response.close()
                }
            })
        } catch (_: Exception) {
        }
    }

    /**
     * Non-blocking lightweight query to the local Bridge endpoint (which transparently routes
     * over LAN or 5G 443) asking whether the remote Windows foreground focus is an editable text input.
     *
     * Sends `require_pointer_hit=true` (backwards-compatible with older Bridges) so clicking a
     * non-editable area while focus lingers in a bottom composer does not falsely trigger IME.
     *
     * Timeouts (connect=600ms, read=1500ms, call=2200ms); invalid/placeholder host_id, network
     * failures, or legacy Bridge 400/404/unsupported responses silently deliver (null, null).
     */
    fun queryInputFocus(
        hostId: String,
        sessionId: String = "",
        callback: (editable: Boolean?, cursorKind: String?) -> Unit,
    ) {
        val base = localBaseUrl()
        val token = authTokenProvider().trim()
        val payload = buildInputFocusQueryPayload(hostId, sessionId)
        if (base == null || token.isEmpty() || payload == null) {
            callback(null, null)
            return
        }
        try {
            val req = Request.Builder()
                .url("$base/api/v1/remote/signal")
                .header("Authorization", "Bearer $token")
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .build()
            fastProbeHttp.newCall(req).enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    callback(null, null)
                }

                override fun onResponse(call: Call, response: Response) {
                    response.use { resp ->
                        if (!resp.isSuccessful) {
                            callback(null, null)
                            return
                        }
                        val raw = try {
                            resp.body?.string().orEmpty()
                        } catch (_: Exception) {
                            ""
                        }
                        val parsed = parseInputFocusResponse(raw)
                        callback(parsed.editable, parsed.cursorKind)
                    }
                }
            })
        } catch (_: Exception) {
            callback(null, null)
        }
    }

    fun shutdown() {
        try {
            http.dispatcher.cancelAll()
            http.connectionPool.evictAll()
            http.dispatcher.executorService.shutdown()
        } catch (_: Exception) {
        }
    }

    private fun sha256Hex(text: String): String {
        val md = MessageDigest.getInstance("SHA-256")
        val bytes = md.digest(text.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            sb.append(String.format("%02x", b.toInt() and 0xFF))
        }
        return sb.toString()
    }

    companion object {
        const val NON_IMMEDIATE_IDLE_SHUTDOWN_SEC = 45

        /**
         * Validates that a target host ID refers to a real remote PC rather than an empty string
         * or local placeholder ("dev_local"). Prevents accidentally querying with the phone's ID.
         */
        fun isValidTargetHostId(hostId: String?): Boolean {
            val trimmed = hostId?.trim().orEmpty()
            return trimmed.isNotEmpty() && !trimmed.equals("dev_local", ignoreCase = true)
        }

        fun resolveStopSessionTargets(
            primarySessionId: String,
            extraSessionIds: Collection<String>,
            immediate: Boolean,
        ): List<String?> {
            val allIds = LinkedHashSet<String>()
            val primaryClean = primarySessionId.trim()
            if (primaryClean.isNotEmpty()) allIds.add(primaryClean)
            for (raw in extraSessionIds) {
                val clean = raw.trim()
                if (clean.isNotEmpty()) allIds.add(clean)
            }
            if (allIds.isEmpty()) {
                return if (immediate) listOf(null) else emptyList()
            }
            return allIds.toList()
        }

        fun buildStopSessionPayload(sessionId: String?, immediate: Boolean): String {
            val bodyObj = JSONObject()
                .put("immediate", immediate)
                .put("idle_shutdown_sec", if (immediate) 0 else NON_IMMEDIATE_IDLE_SHUTDOWN_SEC)
            val cleanSid = sessionId?.trim().orEmpty()
            if (cleanSid.isNotEmpty()) {
                bodyObj.put("session_id", cleanSid)
            }
            return bodyObj.toString()
        }

        fun buildInputFocusQueryPayload(hostId: String?, sessionId: String? = null): String? {
            val effectiveHostId = hostId?.trim().orEmpty()
            if (!isValidTargetHostId(effectiveHostId)) return null
            val obj = JSONObject()
                .put("host_id", effectiveHostId)
                .put("action", "query_input_focus")
                .put("require_pointer_hit", true)
            val effectiveSessionId = sessionId?.trim().orEmpty()
            if (effectiveSessionId.isNotEmpty()) {
                obj.put("session_id", effectiveSessionId)
            }
            return obj.toString()
        }

        fun buildRemoteHeartbeatPayload(hostId: String?, sessionId: String?): String? {
            val effectiveHostId = hostId?.trim().orEmpty()
            if (!isValidTargetHostId(effectiveHostId)) return null
            return JSONObject()
                .put("host_id", effectiveHostId)
                .put("session_id", sessionId?.trim().orEmpty())
                .put("action", "heartbeat")
                .toString()
        }

        private fun extractOptionalBoolean(target: JSONObject, keys: List<String>): Boolean? =
            keys.firstNotNullOfOrNull { key ->
                if (target.has(key) && !target.isNull(key)) {
                    when (val rawVal = target.opt(key)) {
                        is Boolean -> rawVal
                        is Number -> rawVal.toInt() != 0
                        is String -> when (rawVal.trim().lowercase()) {
                            "true", "1", "yes" -> true
                            "false", "0", "no" -> false
                            else -> null
                        }
                        else -> null
                    }
                } else {
                    null
                }
            }

        /**
         * Pure parser for `/api/v1/remote/signal` (`query_input_focus`) JSON responses.
         * Supports both `{ok, data: {editable, cursor_kind, pointer_in_focus_rect, point_editable}}`
         * and flat envelopes. Trusts the authoritative `editable` verdict returned by newer Bridges
         * when `require_pointer_hit=true` (preserving contenteditable / Monaco / xterm inputs where
         * `point_editable` can be false while the pointer is inside the focused input or unknown),
         * and falls back to `false` only when `pointer_in_focus_rect == false && point_editable != true`.
         * Older hosts omitting pointer-hit fields continue to work smoothly via `editable` / `cursor_kind`.
         */
        fun parseInputFocusResponse(rawJson: String): InputFocusResult {
            if (rawJson.isBlank()) return InputFocusResult(null, null)
            return try {
                val root = JSONObject(rawJson)
                if (root.has("ok") && !root.optBoolean("ok", true)) {
                    return InputFocusResult(null, null)
                }
                val data = root.optJSONObject("data") ?: root
                if (data.has("supported") && !data.optBoolean("supported", true)) {
                    return InputFocusResult(null, null)
                }
                val target = data.optJSONObject("result") ?: data

                val cursorKind = listOf("cursor_kind", "cursorKind", "cursor")
                    .firstNotNullOfOrNull { key ->
                        if (target.has(key) && !target.isNull(key)) {
                            target.optString(key, "").trim().takeIf { it.isNotEmpty() }
                        } else {
                            null
                        }
                    }

                val explicitEditable = extractOptionalBoolean(
                    target,
                    listOf("editable", "is_editable", "focused_editable", "input_focus"),
                )
                val pointerInFocusRect = extractOptionalBoolean(
                    target,
                    listOf("pointer_in_focus_rect", "pointerInFocusRect", "cursor_inside_focus", "cursorInsideFocus"),
                )
                val pointEditable = extractOptionalBoolean(
                    target,
                    listOf("point_editable", "pointEditable", "pointer_editable", "pointerEditable"),
                )

                val inferredEditable = when {
                    cursorKind == null -> null
                    cursorKind.equals("ibeam", ignoreCase = true) ||
                        cursorKind.equals("i-beam", ignoreCase = true) ||
                        cursorKind.equals("text", ignoreCase = true) -> true
                    else -> null
                }

                val resolvedEditable = when {
                    explicitEditable == false -> false
                    pointerInFocusRect == false && pointEditable != true -> false
                    explicitEditable != null -> explicitEditable
                    else -> inferredEditable ?: pointEditable
                }

                InputFocusResult(
                    editable = resolvedEditable,
                    cursorKind = cursorKind,
                    pointerInFocusRect = pointerInFocusRect,
                    pointEditable = pointEditable,
                )
            } catch (_: Exception) {
                InputFocusResult(null, null)
            }
        }
    }
}
