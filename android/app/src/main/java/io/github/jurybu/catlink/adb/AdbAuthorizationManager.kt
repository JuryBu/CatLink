package io.github.jurybu.catlink.adb

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkNativeHelpers
import io.github.jurybu.catlink.CatLinkRelayCrypto
import io.github.jurybu.catlink.MainActivity
import io.github.jurybu.catlink.R
import io.github.jurybu.catlink.RelayConfigStore
import io.github.jurybu.catlink.RelayPushService
import io.github.jurybu.catlink.remote.RemoteTunnelProtocol
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs

/**
 * Pure JVM-testable cryptographic proof and payload parser for remote ADB authorization,
 * strictly byte-for-byte aligned with `mcps/cloud-relay/src/gateway/remote-adb.mjs`.
 */
object AdbAuthProtocol {

    const val OP_ADB_AUTH_REQUEST = "catlink_adb_auth_request"
    const val OP_ADB_REVOKED = "catlink_adb_revoked"
    const val DEFAULT_DURATION_SEC = 900
    const val MIN_DURATION_SEC = 60
    const val MAX_DURATION_SEC = 3600
    const val DEFAULT_RELAY_SNI = "catremote-v1.internal"
    private const val DEFAULT_APPROVAL_TTL_MS = 180_000L

    data class AdbAuthRequest(
        val sessionId: String,
        val requesterMachine: String,
        val purpose: String,
        val mode: String,
        val durationSec: Int,
        val requestedAtMs: Long,
        val expiresAtMs: Long,
        val ticket: String,
        val relaySni: String,
        val relayNodes: List<AdbRelayNode>,
    )

    fun parseAuthRequest(meta: JSONObject): AdbAuthRequest? {
        val sessionId = meta.optString("session_id", "").trim()
        if (sessionId.isEmpty() || sessionId.length > 128 || sessionId.any { it.isWhitespace() }) {
            return null
        }
        val ticket = meta.optString("ticket", "").trim()
        if (ticket.isEmpty()) return null

        val relayObj = meta.optJSONObject("relay") ?: return null
        val defaultSni = relayObj.optString("sni", DEFAULT_RELAY_SNI).trim().ifBlank { DEFAULT_RELAY_SNI }
        val nodesArr = relayObj.optJSONArray("nodes") ?: return null
        val nodes = ArrayList<AdbRelayNode>()
        val seenIds = HashSet<String>()
        for (i in 0 until nodesArr.length()) {
            val item = nodesArr.optJSONObject(i) ?: continue
            val host = item.optString("host", "").trim()
            val port = item.optInt("port", 443)
            val sni = item.optString("sni", "").trim().ifBlank { defaultSni }
            val pin = RemoteTunnelProtocol.normalizePinHex(item.optString("cert_sha256", ""))
            if (host.isEmpty() || port !in 1..65535 || pin == null || !RemoteTunnelProtocol.isValidSniHostname(sni)) {
                continue
            }
            val nodeId = item.optString("node_id", "").trim().ifBlank { "$host:$port" }
            if (!seenIds.add(nodeId)) continue
            val priority = item.optInt("priority", 100)
            nodes.add(
                AdbRelayNode(
                    nodeId = nodeId,
                    host = host,
                    port = port,
                    sni = sni,
                    certSha256 = pin,
                    priority = priority,
                )
            )
        }
        if (nodes.isEmpty()) return null

        val rawMode = meta.optString("mode", "connect").trim().lowercase(Locale.ROOT)
        val normalizedMode = if (rawMode == "pair") "pair" else "connect"
        val rawDuration = meta.optInt("duration_sec", DEFAULT_DURATION_SEC)
        val durationSec = rawDuration.coerceIn(MIN_DURATION_SEC, MAX_DURATION_SEC)
        val requestedAtMs = meta.optLong("requested_at_ms", 0L)
        val rawExpiresAtMs = meta.optLong("expires_at_ms", 0L)
        val expiresAtMs = if (rawExpiresAtMs > 0L) {
            rawExpiresAtMs
        } else if (requestedAtMs > 0L) {
            requestedAtMs + DEFAULT_APPROVAL_TTL_MS
        } else {
            System.currentTimeMillis() + DEFAULT_APPROVAL_TTL_MS
        }

        val requesterMachine = meta.optString("requester_machine", "").trim().ifBlank { "unknown" }
        val purpose = meta.optString("purpose", "").trim().ifBlank { "无线调试" }

        return AdbAuthRequest(
            sessionId = sessionId,
            requesterMachine = requesterMachine,
            purpose = purpose,
            mode = normalizedMode,
            durationSec = durationSec,
            requestedAtMs = requestedAtMs,
            expiresAtMs = expiresAtMs,
            ticket = ticket,
            relaySni = defaultSni,
            relayNodes = nodes,
        )
    }

    private fun optNonNullString(obj: JSONObject, key: String): String {
        val raw = obj.opt(key)
        return if (raw is String) raw.trim() else ""
    }

    fun verifyAuthRequestProof(authToken: String, meta: JSONObject): Boolean {
        if (authToken.isBlank()) return false
        val sessionId = optNonNullString(meta, "session_id")
        if (sessionId.isEmpty()) return false
        val provided = optNonNullString(meta, "sync_proof_v2")
            .ifBlank { optNonNullString(meta, "sync_proof") }
        if (provided.isEmpty()) return false

        val rawDuration = meta.opt("duration_sec") as? Number ?: return false
        val rawRequestedAt = meta.opt("requested_at_ms") as? Number ?: return false
        val requesterMachine = (meta.opt("requester_machine") as? String).orEmpty()
        val purpose = (meta.opt("purpose") as? String).orEmpty()
        val mode = (meta.opt("mode") as? String).orEmpty()

        val expected = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = authToken,
            op = OP_ADB_AUTH_REQUEST,
            entityId = "adb",
            versionToken = sessionId,
            payloadFields = mapOf(
                "requester_machine" to requesterMachine,
                "purpose" to purpose,
                "mode" to mode,
                "duration_sec" to rawDuration.toInt(),
                "requested_at_ms" to rawRequestedAt.toLong(),
            ),
        )
        if (!CatLinkRelayCrypto.constantTimeHexEquals(provided, expected)) return false

        // When gateway v1.10.0+ includes sync_proof_v3, cryptographically verify expires_at_ms,
        // ticket_sha256, and relay nodes/sni to prevent cluster-peer tampering.
        val providedV3 = optNonNullString(meta, "sync_proof_v3")
        if (providedV3.isNotEmpty()) {
            val rawExpiresAt = meta.opt("expires_at_ms") as? Number ?: return false
            val ticket = optNonNullString(meta, "ticket")
            val relayObj = meta.optJSONObject("relay") ?: return false
            if (ticket.isEmpty()) return false
            val ticketSha256 = CatLinkRelayCrypto.sha256Hex(ticket.toByteArray(Charsets.UTF_8))
            val expectedV3 = CatLinkRelayCrypto.computeSyncProofV2(
                authToken = authToken,
                op = OP_ADB_AUTH_REQUEST,
                entityId = "adb",
                versionToken = sessionId,
                payloadFields = mapOf(
                    "requester_machine" to requesterMachine,
                    "purpose" to purpose,
                    "mode" to mode,
                    "duration_sec" to rawDuration.toInt(),
                    "requested_at_ms" to rawRequestedAt.toLong(),
                    "expires_at_ms" to rawExpiresAt.toLong(),
                    "ticket_sha256" to ticketSha256,
                    "relay" to relayObj,
                ),
            )
            if (!CatLinkRelayCrypto.constantTimeHexEquals(providedV3, expectedV3)) return false
        }
        return true
    }

    fun verifyRevokedProof(authToken: String, meta: JSONObject): Boolean {
        if (authToken.isBlank()) return false
        val sessionId = optNonNullString(meta, "session_id")
        if (sessionId.isEmpty()) return false
        val provided = optNonNullString(meta, "sync_proof_v2")
            .ifBlank { optNonNullString(meta, "sync_proof") }
        if (provided.isEmpty()) return false

        val reason = (meta.opt("reason") as? String).orEmpty()
        val rawRevokedAt = meta.opt("revoked_at_ms") as? Number ?: return false

        val expected = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = authToken,
            op = OP_ADB_REVOKED,
            entityId = "adb",
            versionToken = sessionId,
            payloadFields = mapOf(
                "reason" to reason,
                "revoked_at_ms" to rawRevokedAt.toLong(),
            ),
        )
        return CatLinkRelayCrypto.constantTimeHexEquals(provided, expected)
    }

    /**
     * Pure JVM-testable sanitizer building the WebView-facing ADB state snapshot.
     * Strictly excludes single-use relay tickets, relay node host IPs, cert pins, and sync proofs.
     */
    fun buildSanitizedStateJson(
        status: AdbSessionStatus,
        pending: AdbAuthRequest?,
        active: ActiveAdbSession?,
        discoveryJson: JSONObject,
        lastError: String?,
        updatedAtMs: Long,
        tunnelAlive: Boolean,
        pairAssistActive: Boolean = false,
    ): String {
        val pendingJson = if (pending != null) {
            val safeNodes = JSONArray()
            for (node in pending.relayNodes) {
                safeNodes.put(JSONObject().put("node_id", node.nodeId))
            }
            JSONObject()
                .put("session_id", pending.sessionId)
                .put("requester_machine", pending.requesterMachine)
                .put("purpose", pending.purpose)
                .put("mode", pending.mode)
                .put("duration_sec", pending.durationSec)
                .put("requested_at_ms", pending.requestedAtMs)
                .put("expires_at_ms", pending.expiresAtMs)
                .put("relay_node_count", pending.relayNodes.size)
                .put("relay_nodes", safeNodes)
        } else {
            JSONObject.NULL
        }

        val activeJson = if (active != null) {
            JSONObject()
                .put("session_id", active.sessionId)
                .put("requester_machine", active.requesterMachine)
                .put("purpose", active.purpose)
                .put("mode", active.mode)
                .put("adb_port", active.adbPort ?: JSONObject.NULL)
                .put("adb_pair_port", active.adbPairPort ?: JSONObject.NULL)
                .put("relay_node_id", active.relayNodeId)
                .put("connected_at_ms", active.connectedAtMs)
                .put("expires_at_ms", active.expiresAtMs)
                .put("local_port", active.localPort ?: JSONObject.NULL)
                .put("pair_local_port", active.pairLocalPort ?: JSONObject.NULL)
                .put("tunnel_alive", tunnelAlive)
                .put("auto_connected", active.autoConnected ?: JSONObject.NULL)
                .put("key_expired_need_pair", active.keyExpiredNeedPair)
                .put("auto_paired", active.autoPaired ?: JSONObject.NULL)
                .put("status_hint", active.statusHint ?: JSONObject.NULL)
        } else {
            JSONObject.NULL
        }

        return JSONObject()
            .put("status", status.wireValue)
            .put("pending_request", pendingJson)
            .put("active_session", activeJson)
            .put("discovery", discoveryJson)
            .put("last_error", lastError ?: JSONObject.NULL)
            .put("updated_at_ms", updatedAtMs)
            .put("pair_assist_active", pairAssistActive)
            .toString()
    }
}

enum class AdbSessionStatus(val wireValue: String) {
    IDLE("idle"),
    PENDING_APPROVAL("pending_approval"),
    CONNECTING("connecting"),
    ACTIVE("active"),
}

data class ActiveAdbSession(
    val sessionId: String,
    val requesterMachine: String,
    val purpose: String,
    val mode: String,
    val adbPort: Int?,
    val adbPairPort: Int?,
    val relayNodeId: String,
    val connectedAtMs: Long,
    val expiresAtMs: Long,
    val localPort: Int? = null,
    val pairLocalPort: Int? = null,
    val autoConnected: Boolean? = null,
    val keyExpiredNeedPair: Boolean = false,
    val autoPaired: Boolean? = null,
    val statusHint: String? = null,
)

data class AdbTransitionResult(
    val ok: Boolean,
    val error: String? = null,
    val duplicate: Boolean = false,
)

/**
 * Pure JVM-testable finite state machine enforcing explicit human approval before any ADB tunnel
 * can transition to [AdbSessionStatus.CONNECTING] or [AdbSessionStatus.ACTIVE].
 */
class AdbSessionStateMachine {

    private val lock = Any()
    private var status: AdbSessionStatus = AdbSessionStatus.IDLE
    private var pendingRequest: AdbAuthProtocol.AdbAuthRequest? = null
    private var connectingRequest: AdbAuthProtocol.AdbAuthRequest? = null
    private var activeSession: ActiveAdbSession? = null
    private var lastError: String? = null
    private var updatedAtMs: Long = 0L
    private var armedPairSessionId: String? = null
    private val terminalSessionIds = LinkedHashSet<String>()

    private fun rememberTerminalSessionLocked(sessionId: String?) {
        val clean = sessionId?.trim().orEmpty()
        if (clean.isEmpty()) return
        if (terminalSessionIds.contains(clean)) return
        while (terminalSessionIds.size >= MAX_TERMINAL_SESSION_IDS) {
            val oldest = terminalSessionIds.iterator().next()
            terminalSessionIds.remove(oldest)
        }
        terminalSessionIds.add(clean)
    }

    fun currentStatus(): AdbSessionStatus = synchronized(lock) { status }

    fun pendingRequest(): AdbAuthProtocol.AdbAuthRequest? = synchronized(lock) { pendingRequest }

    fun connectingRequest(): AdbAuthProtocol.AdbAuthRequest? = synchronized(lock) { connectingRequest }

    fun activeSession(): ActiveAdbSession? = synchronized(lock) { activeSession }

    fun lastError(): String? = synchronized(lock) { lastError }

    fun updatedAtMs(): Long = synchronized(lock) { updatedAtMs }

    fun isPairAssistArmed(): Boolean = synchronized(lock) {
        status == AdbSessionStatus.PENDING_APPROVAL &&
            pendingRequest?.mode == "pair" &&
            !armedPairSessionId.isNullOrEmpty() &&
            pendingRequest?.sessionId == armedPairSessionId
    }

    fun isPairAssistArmedFor(sessionId: String): Boolean = synchronized(lock) {
        val clean = sessionId.trim()
        clean.isNotEmpty() &&
            status == AdbSessionStatus.PENDING_APPROVAL &&
            pendingRequest?.mode == "pair" &&
            pendingRequest?.sessionId == clean &&
            armedPairSessionId == clean
    }

    /**
     * Explicit foreground arming gate: only after the owner taps "Start pairing assist" inside
     * the foreground AdbAuthModal may the notification RemoteInput submit a 6-digit pairing code
     * for that exact pending `pair` session.
     */
    fun armPairAssist(
        sessionId: String,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        if (status != AdbSessionStatus.PENDING_APPROVAL) {
            return@synchronized AdbTransitionResult(ok = false, error = "当前没有待处理的配对请求")
        }
        val req = pendingRequest
            ?: return@synchronized AdbTransitionResult(ok = false, error = "缺少待确认的配对请求")
        val target = sessionId.trim()
        if (target.isEmpty() || req.sessionId != target) {
            return@synchronized AdbTransitionResult(ok = false, error = "会话编号不匹配")
        }
        if (req.mode != "pair") {
            return@synchronized AdbTransitionResult(ok = false, error = "当前会话不是配对模式")
        }
        if (req.expiresAtMs > 0L && nowMs >= req.expiresAtMs) {
            rememberTerminalSessionLocked(req.sessionId)
            status = AdbSessionStatus.IDLE
            pendingRequest = null
            armedPairSessionId = null
            lastError = "授权请求已过期，请由电脑端重新发起"
            updatedAtMs = nowMs
            return@synchronized AdbTransitionResult(ok = false, error = lastError)
        }
        armedPairSessionId = req.sessionId
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true)
    }

    fun clearPairAssist() = synchronized(lock) {
        armedPairSessionId = null
    }

    /**
     * Atomically replaces an active `connect` session with a server-upgraded `pair` request
     * when Android's 7-day ADB key timeout causes key expiration.
     */
    fun replaceActiveWithUpgradedRequest(
        fromSessionId: String,
        nextRequest: AdbAuthProtocol.AdbAuthRequest,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        if (status != AdbSessionStatus.ACTIVE) {
            return@synchronized AdbTransitionResult(ok = false, error = "当前没有可升级的活跃连接会话")
        }
        val cur = activeSession
            ?: return@synchronized AdbTransitionResult(ok = false, error = "缺少活跃会话")
        val cleanFrom = fromSessionId.trim()
        if (cleanFrom.isEmpty() || cur.sessionId != cleanFrom) {
            return@synchronized AdbTransitionResult(ok = false, error = "会话编号不匹配")
        }
        if (nextRequest.mode != "pair") {
            return@synchronized AdbTransitionResult(ok = false, error = "升级目标必须为配对模式")
        }
        if (nextRequest.sessionId == cur.sessionId) {
            return@synchronized AdbTransitionResult(ok = false, error = "升级后的会话编号与原会话冲突")
        }
        if (nextRequest.requestedAtMs > 0L && abs(nowMs - nextRequest.requestedAtMs) > MAX_REQUEST_AGE_MS) {
            return@synchronized AdbTransitionResult(ok = false, error = "升级后的配对请求时间已过期")
        }
        val cappedExpiresAt = if (nextRequest.requestedAtMs > 0L && nextRequest.expiresAtMs > 0L) {
            minOf(nextRequest.expiresAtMs, nextRequest.requestedAtMs + MAX_APPROVAL_TTL_MS)
        } else {
            nextRequest.expiresAtMs
        }
        val effectiveReq = if (cappedExpiresAt != nextRequest.expiresAtMs) {
            nextRequest.copy(expiresAtMs = cappedExpiresAt)
        } else {
            nextRequest
        }
        if (effectiveReq.expiresAtMs > 0L && nowMs >= effectiveReq.expiresAtMs) {
            return@synchronized AdbTransitionResult(ok = false, error = "升级后的配对请求已过期")
        }
        if (terminalSessionIds.contains(effectiveReq.sessionId)) {
            return@synchronized AdbTransitionResult(ok = false, error = "重复的配对会话编号", duplicate = true)
        }
        rememberTerminalSessionLocked(cur.sessionId)
        status = AdbSessionStatus.PENDING_APPROVAL
        pendingRequest = effectiveReq
        connectingRequest = null
        activeSession = null
        armedPairSessionId = null
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true)
    }

    fun failActiveUpgradeToIdle(
        fromSessionId: String,
        error: String,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        if (status != AdbSessionStatus.ACTIVE) return@synchronized false
        val cur = activeSession ?: return@synchronized false
        if (fromSessionId.isNotBlank() && cur.sessionId != fromSessionId.trim()) return@synchronized false
        rememberTerminalSessionLocked(cur.sessionId)
        status = AdbSessionStatus.IDLE
        pendingRequest = null
        connectingRequest = null
        activeSession = null
        armedPairSessionId = null
        lastError = error
        updatedAtMs = nowMs
        true
    }

    fun onIncomingRequest(
        request: AdbAuthProtocol.AdbAuthRequest,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        if (request.requestedAtMs > 0L && abs(nowMs - request.requestedAtMs) > MAX_REQUEST_AGE_MS) {
            return@synchronized AdbTransitionResult(ok = false, error = "授权请求时间已过期")
        }
        val cappedExpiresAt = if (request.requestedAtMs > 0L && request.expiresAtMs > 0L) {
            minOf(request.expiresAtMs, request.requestedAtMs + MAX_APPROVAL_TTL_MS)
        } else {
            request.expiresAtMs
        }
        val effectiveReq = if (cappedExpiresAt != request.expiresAtMs) {
            request.copy(expiresAtMs = cappedExpiresAt)
        } else {
            request
        }
        if (effectiveReq.expiresAtMs > 0L && nowMs >= effectiveReq.expiresAtMs) {
            return@synchronized AdbTransitionResult(ok = false, error = "授权请求已过期")
        }
        if (terminalSessionIds.contains(effectiveReq.sessionId)) {
            return@synchronized AdbTransitionResult(ok = false, error = "duplicate", duplicate = true)
        }
        if (status == AdbSessionStatus.PENDING_APPROVAL && pendingRequest?.sessionId == effectiveReq.sessionId) {
            return@synchronized AdbTransitionResult(ok = false, error = "duplicate", duplicate = true)
        }
        if (status == AdbSessionStatus.CONNECTING && connectingRequest?.sessionId == effectiveReq.sessionId) {
            return@synchronized AdbTransitionResult(ok = false, error = "duplicate", duplicate = true)
        }
        if (status == AdbSessionStatus.ACTIVE && activeSession?.sessionId == effectiveReq.sessionId) {
            return@synchronized AdbTransitionResult(ok = false, error = "duplicate", duplicate = true)
        }
        if (status == AdbSessionStatus.CONNECTING || status == AdbSessionStatus.ACTIVE) {
            return@synchronized AdbTransitionResult(ok = false, error = "已有活跃无线调试会话，请先断开后再批准新请求")
        }
        status = AdbSessionStatus.PENDING_APPROVAL
        pendingRequest = effectiveReq
        connectingRequest = null
        activeSession = null
        armedPairSessionId = null
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true)
    }

    fun beginApproval(
        sessionId: String,
        nowMs: Long = System.currentTimeMillis(),
    ): Pair<AdbTransitionResult, AdbAuthProtocol.AdbAuthRequest?> = synchronized(lock) {
        if (status != AdbSessionStatus.PENDING_APPROVAL) {
            return@synchronized AdbTransitionResult(
                ok = false,
                error = "当前状态(${status.wireValue})不允许直接授权",
            ) to null
        }
        val req = pendingRequest
            ?: return@synchronized AdbTransitionResult(ok = false, error = "缺少待确认的授权请求") to null
        val targetId = sessionId.trim()
        if (targetId.isEmpty() || req.sessionId != targetId) {
            return@synchronized AdbTransitionResult(ok = false, error = "会话编号不匹配") to null
        }
        if (req.expiresAtMs > 0L && nowMs >= req.expiresAtMs) {
            rememberTerminalSessionLocked(req.sessionId)
            status = AdbSessionStatus.IDLE
            pendingRequest = null
            armedPairSessionId = null
            lastError = "授权请求已过期，请由电脑端重新发起"
            updatedAtMs = nowMs
            return@synchronized AdbTransitionResult(ok = false, error = lastError) to null
        }
        status = AdbSessionStatus.CONNECTING
        connectingRequest = req
        pendingRequest = null
        armedPairSessionId = null
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true) to req
    }

    fun setActiveError(
        sessionId: String,
        error: String,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        if (status != AdbSessionStatus.ACTIVE) return@synchronized false
        val cur = activeSession ?: return@synchronized false
        if (sessionId.isNotBlank() && cur.sessionId != sessionId.trim()) return@synchronized false
        lastError = error
        updatedAtMs = nowMs
        true
    }

    fun setPendingError(
        sessionId: String,
        error: String,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        if (status != AdbSessionStatus.PENDING_APPROVAL) return@synchronized false
        val req = pendingRequest ?: return@synchronized false
        if (sessionId.isNotBlank() && req.sessionId != sessionId.trim()) return@synchronized false
        lastError = error
        updatedAtMs = nowMs
        true
    }

    fun failConnecting(
        sessionId: String,
        error: String,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        if (status != AdbSessionStatus.CONNECTING) {
            return@synchronized AdbTransitionResult(ok = false, error = "not_connecting")
        }
        val req = connectingRequest
        if (sessionId.isNotBlank() && req != null && req.sessionId != sessionId.trim()) {
            return@synchronized AdbTransitionResult(ok = false, error = "session_mismatch")
        }
        rememberTerminalSessionLocked(req?.sessionId ?: sessionId)
        status = AdbSessionStatus.IDLE
        connectingRequest = null
        activeSession = null
        lastError = error
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true)
    }

    fun markActive(
        session: ActiveAdbSession,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        if (status != AdbSessionStatus.CONNECTING) {
            return@synchronized AdbTransitionResult(
                ok = false,
                error = "非法状态跃迁：不能从 ${status.wireValue} 直接进入 active",
            )
        }
        val req = connectingRequest
        if (req == null || req.sessionId != session.sessionId) {
            return@synchronized AdbTransitionResult(ok = false, error = "会话编号不匹配")
        }
        status = AdbSessionStatus.ACTIVE
        connectingRequest = null
        pendingRequest = null
        activeSession = session
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true)
    }

    fun updateActiveMetadata(
        sessionId: String,
        localPort: Int?,
        pairLocalPort: Int?,
        expiresAtMs: Long?,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean = synchronized(lock) {
        if (status != AdbSessionStatus.ACTIVE) return@synchronized false
        val current = activeSession ?: return@synchronized false
        if (current.sessionId != sessionId.trim()) return@synchronized false
        val nextExpires = if (expiresAtMs != null && expiresAtMs > 0L) {
            minOf(current.expiresAtMs, expiresAtMs)
        } else {
            current.expiresAtMs
        }
        activeSession = current.copy(
            localPort = localPort ?: current.localPort,
            pairLocalPort = pairLocalPort ?: current.pairLocalPort,
            expiresAtMs = nextExpires,
        )
        updatedAtMs = nowMs
        true
    }

    fun deny(
        sessionId: String = "",
        reason: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        if (status != AdbSessionStatus.PENDING_APPROVAL) {
            return@synchronized AdbTransitionResult(ok = false, error = "当前没有待处理的授权请求")
        }
        val req = pendingRequest
        val target = sessionId.trim()
        if (target.isNotEmpty() && req != null && req.sessionId != target) {
            return@synchronized AdbTransitionResult(ok = false, error = "会话编号不匹配")
        }
        rememberTerminalSessionLocked(req?.sessionId ?: target)
        status = AdbSessionStatus.IDLE
        pendingRequest = null
        armedPairSessionId = null
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true, error = reason)
    }

    fun revoke(
        sessionId: String = "",
        reason: String? = null,
        nowMs: Long = System.currentTimeMillis(),
    ): AdbTransitionResult = synchronized(lock) {
        val target = sessionId.trim()
        if (status == AdbSessionStatus.IDLE) {
            return@synchronized AdbTransitionResult(ok = false, error = "当前没有活跃会话")
        }
        val currentId = when (status) {
            AdbSessionStatus.PENDING_APPROVAL -> pendingRequest?.sessionId
            AdbSessionStatus.CONNECTING -> connectingRequest?.sessionId
            AdbSessionStatus.ACTIVE -> activeSession?.sessionId
            AdbSessionStatus.IDLE -> null
        }
        if (target.isNotEmpty() && currentId != target) {
            return@synchronized AdbTransitionResult(ok = false, error = "会话编号不匹配")
        }
        rememberTerminalSessionLocked(currentId ?: target)
        status = AdbSessionStatus.IDLE
        pendingRequest = null
        connectingRequest = null
        activeSession = null
        armedPairSessionId = null
        lastError = null
        updatedAtMs = nowMs
        AdbTransitionResult(ok = true, error = reason)
    }

    fun expirePendingIfNeeded(nowMs: Long = System.currentTimeMillis()): Boolean = synchronized(lock) {
        if (status != AdbSessionStatus.PENDING_APPROVAL) return@synchronized false
        val req = pendingRequest ?: return@synchronized false
        if (req.expiresAtMs > 0L && nowMs >= req.expiresAtMs) {
            rememberTerminalSessionLocked(req.sessionId)
            status = AdbSessionStatus.IDLE
            pendingRequest = null
            armedPairSessionId = null
            lastError = null
            updatedAtMs = nowMs
            return@synchronized true
        }
        false
    }

    fun reset(nowMs: Long = System.currentTimeMillis()) = synchronized(lock) {
        status = AdbSessionStatus.IDLE
        pendingRequest = null
        connectingRequest = null
        activeSession = null
        armedPairSessionId = null
        lastError = null
        terminalSessionIds.clear()
        updatedAtMs = nowMs
    }

    companion object {
        private const val MAX_TERMINAL_SESSION_IDS = 64
        private const val MAX_REQUEST_AGE_MS = 5 * 60 * 1000L
        private const val MAX_APPROVAL_TTL_MS = 10 * 60 * 1000L
    }
}

/**
 * Process-wide Android runtime coordinator for Remote Wireless ADB authorization,
 * notification prompting/countdown, two-phase deadlock-free tunnel setup, and revocation.
 */
object AdbAuthorizationManager {

    const val NOTIF_ID_ADB_PROMPT = 1011
    const val NOTIF_ID_ADB_ACTIVE = 1012
    const val NOTIF_ID_ADB_PAIR_INPUT = 1013
    const val ACTION_ADB_DENY = "io.github.jurybu.catlink.ADB_DENY"
    const val ACTION_ADB_REVOKE = "io.github.jurybu.catlink.ADB_REVOKE"
    const val ACTION_ADB_SUBMIT_PAIR_CODE = "io.github.jurybu.catlink.ADB_SUBMIT_PAIR_CODE"
    const val EXTRA_ADB_SESSION_ID = "adb_session_id"
    const val EXTRA_ADB_PAIR_CODE_KEY = "adb_pair_code_input"
    const val EXTRA_OPEN_ADB_PROMPT = "open_adb_prompt"

    private const val ERR_NO_ADB_PORT =
        "未检测到本机无线调试端口，请先开启系统无线调试或预开 5555 端口后点刷新检测"
    private const val ERR_NO_ADB_PAIR_PORT =
        "未检测到系统无线配对端口，请点击「去配对」进入系统无线调试并打开「使用配对码配对设备」"

    private val stateMachine = AdbSessionStateMachine()
    private val runtimeLock = Any()
    private val discoveryInFlight = AtomicBoolean(false)
    private val upgradeInFlight = AtomicBoolean(false)
    private val pairSubmitInFlight = AtomicBoolean(false)

    @Volatile
    private var activeTunnel: AdbReverseRelayTunnel? = null

    @Volatile
    private var activePairWatcher: Closeable? = null

    @Volatile
    private var activeRespondCall: Call? = null

    @Volatile
    private var activeUpgradeCall: Call? = null

    @Volatile
    private var upgradingFromSessionId: String? = null

    @Volatile
    private var activeExpiryFuture: ScheduledFuture<*>? = null

    @Volatile
    private var pendingExpiryFuture: ScheduledFuture<*>? = null

    fun isPendingApproval(): Boolean = stateMachine.currentStatus() == AdbSessionStatus.PENDING_APPROVAL

    private val workerExecutor = Executors.newCachedThreadPool { r ->
        Thread(r, "catlink-adb-mgr").apply { isDaemon = true }
    }

    private val timerScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "catlink-adb-timer").apply { isDaemon = true }
    }

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(52, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build()
    }

    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    fun onAuthRequestReceived(
        context: Context,
        data: JSONObject,
        source: String = "realtime",
        emitEvent: ((String) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        val parsed = AdbAuthProtocol.parseAuthRequest(data)
        if (parsed == null) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "Ignored malformed adb_auth_request from $source")
            return
        }
        val tr = stateMachine.onIncomingRequest(parsed)
        if (!tr.ok) {
            if (!tr.duplicate) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "AdbMgr",
                    "Skipped adb_auth_request sid=${parsed.sessionId}: ${tr.error}"
                )
            }
            return
        }

        CatLinkDiagLogger.log(
            "INFO",
            "AdbMgr",
            "Pending ADB approval sid=${parsed.sessionId} from=${parsed.requesterMachine} mode=${parsed.mode} nodes=${parsed.relayNodes.size}"
        )
        // Clean up any stale pairing watcher / pair input notification from a superseded pending request
        stopPairWatcherOnly()
        cancelNotifications(appCtx, cancelPrompt = false, cancelActive = false, cancelPairInput = true)
        schedulePendingExpiry(appCtx, parsed.sessionId, parsed.expiresAtMs)
        showAuthPromptNotification(appCtx, parsed)
        emitStateChanged(appCtx, emitEvent)

        // Immediately trigger a bounded one-shot discovery so detected ports populate automatically
        refreshDiscoveryAsync(appCtx, emitEvent)
    }

    fun onRemoteRevoked(
        context: Context,
        sessionId: String,
        reason: String = "revoked_by_remote",
        emitEvent: ((String) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        val cleanSid = sessionId.trim()
        if (cleanSid.isNotEmpty() && cleanSid == upgradingFromSessionId) {
            CatLinkDiagLogger.log("INFO", "AdbMgr", "Ignored remote revoke during in-flight upgrade sid=$cleanSid reason=$reason")
            return
        }
        val matched = stateMachine.revoke(cleanSid, reason)
        if (matched.ok || cleanSid.isEmpty()) {
            teardownTunnelAndTimers()
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)
            CatLinkDiagLogger.log("INFO", "AdbMgr", "Remote ADB revoked sid=$cleanSid reason=$reason")
            emitStateChanged(appCtx, emitEvent)
        }
    }

    fun onRemoteSessionUpdated(
        context: Context,
        data: JSONObject,
        emitEvent: ((String) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        val sid = data.optString("session_id", "").trim()
        if (sid.isEmpty()) return
        val remoteStatus = data.optString("status", "").trim().lowercase(Locale.ROOT)
        when (remoteStatus) {
            "revoked", "denied", "expired", "failed", "closed" -> {
                if (sid == upgradingFromSessionId) {
                    CatLinkDiagLogger.log("INFO", "AdbMgr", "Deferred terminal remote state during in-flight upgrade sid=$sid status=$remoteStatus")
                    return
                }
                val reason = data.optString("reason", remoteStatus).ifBlank { remoteStatus }
                val res = stateMachine.revoke(sid, reason)
                if (res.ok) {
                    teardownTunnelAndTimers()
                    cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)
                    CatLinkDiagLogger.log("INFO", "AdbMgr", "Synced terminal remote ADB state sid=$sid status=$remoteStatus")
                    emitStateChanged(appCtx, emitEvent)
                }
            }
            "active" -> {
                val localPort = data.optInt("local_port", 0).takeIf { it > 0 }
                val pairLocalPort = data.optInt("pair_local_port", 0).takeIf { it > 0 }
                val expiresAt = data.optLong("expires_at_ms", 0L).takeIf { it > 0L }
                if (stateMachine.updateActiveMetadata(sid, localPort, pairLocalPort, expiresAt)) {
                    emitStateChanged(appCtx, emitEvent)
                }
            }
        }
    }

    fun approvePendingSessionAsync(
        context: Context,
        sessionId: String,
        overrideConnectPort: Int = 0,
        overridePairPort: Int = 0,
        pairCode: String = "",
        keepPairProgressNotification: Boolean = false,
        emitEvent: ((String) -> Unit)? = null,
    ): JSONObject {
        val appCtx = context.applicationContext

        if (stateMachine.expirePendingIfNeeded()) {
            stopPairWatcherOnly()
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = false)
            emitStateChanged(appCtx, emitEvent)
        }

        val pending = stateMachine.pendingRequest()
            ?: return JSONObject().put("ok", false).put("error", "当前没有待确认的无线调试请求")
        val targetSid = sessionId.trim().ifBlank { pending.sessionId }
        if (pending.sessionId != targetSid) {
            return JSONObject().put("ok", false).put("error", "会话编号不匹配")
        }

        val rawPairCode = pairCode.trim()
        val validatedPairCode: String? = if (rawPairCode.isNotEmpty()) {
            if (pending.mode != "pair") {
                null
            } else {
                WirelessAdbDiscovery.normalizePairCode(rawPairCode)
                    ?: return JSONObject().put("ok", false).put("error", "6 位配对码格式有误，请输入 6 位纯数字")
            }
        } else {
            null
        }

        val snapshot = WirelessAdbDiscovery.cachedSnapshot(appCtx)
        val tcpip5555Open = snapshot.tcpip5555Open || (
            snapshot.scannedAtMs == 0L &&
                WirelessAdbDiscovery.probeLoopbackPortOpen(WirelessAdbDiscovery.DEFAULT_TCPIP_PORT, 250)
            )
        val resolvedConnectPort = WirelessAdbDiscovery.pickBestAdbConnectPort(
            discoveredConnectPorts = snapshot.connectPorts,
            tcpip5555Open = tcpip5555Open,
            preferredPort = overrideConnectPort,
        )
        // Least privilege: only expose pair port when session explicitly requested mode == "pair".
        val resolvedPairPort = if (pending.mode == "pair") {
            WirelessAdbDiscovery.pickBestAdbPairPort(
                discoveredPairPorts = snapshot.pairPorts,
                preferredPort = overridePairPort,
            )
        } else {
            null
        }

        val portReady = if (pending.mode == "pair") {
            resolvedPairPort != null
        } else {
            resolvedConnectPort != null
        }
        if (!portReady) {
            val missingErr = if (pending.mode == "pair") ERR_NO_ADB_PAIR_PORT else ERR_NO_ADB_PORT
            stateMachine.setPendingError(pending.sessionId, missingErr)
            emitStateChanged(appCtx, emitEvent)
            return JSONObject().put("ok", false).put("error", missingErr)
        }

        val (tr, req) = stateMachine.beginApproval(pending.sessionId)
        if (!tr.ok || req == null) {
            emitStateChanged(appCtx, emitEvent)
            return JSONObject().put("ok", false).put("error", tr.error ?: "无法批准当前无线调试会话")
        }

        stopPairWatcherOnly()
        cancelPendingTimerOnly()
        cancelNotifications(
            appCtx,
            cancelPrompt = true,
            cancelActive = false,
            cancelPairInput = !keepPairProgressNotification,
        )
        emitStateChanged(appCtx, emitEvent)

        val allowedPorts = LinkedHashSet<Int>().apply {
            if (resolvedConnectPort != null) add(resolvedConnectPort)
            if (resolvedPairPort != null) add(resolvedPairPort)
        }

        workerExecutor.execute {
            runApprovalConnectFlow(
                appCtx = appCtx,
                req = req,
                allowedPorts = allowedPorts,
                resolvedConnectPort = resolvedConnectPort,
                resolvedPairPort = resolvedPairPort,
                pairCode = validatedPairCode,
                emitEvent = emitEvent,
            )
        }

        return JSONObject()
            .put("ok", true)
            .put("status", AdbSessionStatus.CONNECTING.wireValue)
            .put("session_id", req.sessionId)
    }

    /**
     * Foreground-initiated Shizuku-style zero-task-switch pairing assist.
     * Arms the exact pending `pair` session, starts a bounded low-power NSD watcher for
     * `_adb-tls-pairing._tcp.` + `_adb-tls-connect._tcp.`, posts a live notification with
     * RemoteInput as soon as the pairing port appears, and opens Android Developer Options.
     */
    fun startPairModeAssistAsync(
        context: Context,
        sessionId: String,
        openSettings: Boolean = true,
        emitEvent: ((String) -> Unit)? = null,
    ): JSONObject {
        val appCtx = context.applicationContext
        if (stateMachine.expirePendingIfNeeded()) {
            stopPairWatcherOnly()
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = false)
            emitStateChanged(appCtx, emitEvent)
        }
        val pending = stateMachine.pendingRequest()
            ?: return JSONObject().put("ok", false).put("error", "当前没有待处理的无线配对请求")
        val targetSid = sessionId.trim().ifBlank { pending.sessionId }
        val armRes = stateMachine.armPairAssist(targetSid)
        if (!armRes.ok) {
            emitStateChanged(appCtx, emitEvent)
            return JSONObject().put("ok", false).put("error", armRes.error ?: "无法启动无线配对监听")
        }

        val remainingMs = if (pending.expiresAtMs > 0L) {
            (pending.expiresAtMs - System.currentTimeMillis()).coerceIn(10_000L, 180_000L)
        } else {
            180_000L
        }

        stopPairWatcherOnly()
        // Post initial notification BEFORE starting watcher so fast NSD callbacks never get overwritten
        val initialPairPort = WirelessAdbDiscovery.cachedSnapshot(appCtx).bestPairPort
        showPairAssistNotification(
            context = appCtx,
            req = pending,
            discoveredPairPort = initialPairPort,
            errorHint = null,
            alertUser = initialPairPort != null,
        )

        val watcher = WirelessAdbDiscovery.startPairingPortWatcher(
            context = appCtx,
            maxDurationMs = remainingMs,
        ) { snap, newlyFoundPairPort ->
            if (!stateMachine.isPairAssistArmedFor(pending.sessionId)) return@startPairingPortWatcher
            val activePairPort = newlyFoundPairPort ?: snap.bestPairPort
            showPairAssistNotification(
                context = appCtx,
                req = pending,
                discoveredPairPort = activePairPort,
                errorHint = null,
                alertUser = newlyFoundPairPort != null,
            )
            emitStateChanged(appCtx, emitEvent)
        }
        synchronized(runtimeLock) {
            activePairWatcher = watcher
        }
        emitStateChanged(appCtx, emitEvent)

        if (openSettings) {
            WirelessAdbDiscovery.openWirelessDebuggingSettings(context)
        }

        CatLinkDiagLogger.log(
            "INFO",
            "AdbMgr",
            "Armed zero-switch pair assist sid=${pending.sessionId} initialPairPort=$initialPairPort"
        )
        return JSONObject()
            .put("ok", true)
            .put("session_id", pending.sessionId)
            .put("pair_assist_active", true)
    }

    /**
     * Handles a 6-digit pairing code submitted via notification RemoteInput without leaving
     * Android's "Pair device with pairing code" dialog. Strictly requires prior foreground arming.
     */
    fun submitPairCodeFromNotificationAsync(
        context: Context,
        sessionId: String,
        rawPairCode: String,
        emitEvent: ((String) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        val targetSid = sessionId.trim()
        val pending = stateMachine.pendingRequest()
        if (pending == null || targetSid.isEmpty() || !stateMachine.isPairAssistArmedFor(targetSid)) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "Rejected unarmed/stale notification pair code submission sid=$targetSid")
            cancelNotifications(appCtx, cancelPrompt = false, cancelActive = false, cancelPairInput = true)
            return
        }

        val cleanCode = WirelessAdbDiscovery.normalizePairCode(rawPairCode)
        if (cleanCode == null) {
            val snapPort = WirelessAdbDiscovery.cachedSnapshot(appCtx).bestPairPort
            showPairAssistNotification(
                context = appCtx,
                req = pending,
                discoveredPairPort = snapPort,
                errorHint = "配对码需为 6 位纯数字，请停留在系统弹窗直接重新输入",
                alertUser = true,
            )
            return
        }

        if (!pairSubmitInFlight.compareAndSet(false, true)) {
            CatLinkDiagLogger.log("INFO", "AdbMgr", "Ignored duplicate concurrent notification pair code submission sid=$targetSid")
            return
        }

        workerExecutor.execute {
            try {
                var snap = WirelessAdbDiscovery.cachedSnapshot(appCtx)
                if (snap.bestPairPort == null) {
                    snap = WirelessAdbDiscovery.discoverOnceSync(appCtx, 900L)
                }
                // Re-verify armed state after blocking discovery so denied/expired sessions never trigger stale errors
                if (!stateMachine.isPairAssistArmedFor(targetSid)) {
                    return@execute
                }
                val pairPort = snap.bestPairPort
                if (pairPort == null) {
                    showPairAssistNotification(
                        context = appCtx,
                        req = pending,
                        discoveredPairPort = null,
                        errorHint = "系统配对弹窗可能已关闭，请重新点开「使用配对码配对设备」后再输入",
                        alertUser = true,
                    )
                    return@execute
                }

                showPairProgressNotification(appCtx, pending, pairPort)
                val res = approvePendingSessionAsync(
                    context = appCtx,
                    sessionId = targetSid,
                    overrideConnectPort = snap.bestConnectPort ?: 0,
                    overridePairPort = pairPort,
                    pairCode = cleanCode,
                    keepPairProgressNotification = true,
                    emitEvent = emitEvent,
                )
                if (!res.optBoolean("ok", false)) {
                    val errMsg = res.optString("error", "配对提交失败")
                    showPairResultAlertNotification(appCtx, "无线配对未完成", errMsg)
                }
            } finally {
                pairSubmitInFlight.set(false)
            }
        }
    }

    /**
     * In-place upgrade of an active `connect` session whose Android wireless ADB key has expired
     * (7-day timeout) into a fresh `pair` session via `POST /api/v1/adb/upgrade-to-pair`.
     */
    fun upgradeActiveSessionToPairAsync(
        context: Context,
        sessionId: String,
        autoArmAndOpenSettings: Boolean = true,
        emitEvent: ((String) -> Unit)? = null,
    ): JSONObject {
        val appCtx = context.applicationContext
        val callerContextRef = WeakReference(context)
        val active = stateMachine.activeSession()
            ?: return JSONObject().put("ok", false).put("error", "当前没有活跃的无线调试会话")
        val targetSid = sessionId.trim().ifBlank { active.sessionId }
        if (active.sessionId != targetSid) {
            return JSONObject().put("ok", false).put("error", "会话编号不匹配")
        }
        if (active.mode != "connect") {
            return JSONObject().put("ok", false).put("error", "当前会话已是配对模式")
        }
        if (!upgradeInFlight.compareAndSet(false, true)) {
            return JSONObject().put("ok", false).put("error", "正在切换为无线配对模式，请稍候")
        }

        val port = RelayPushService.localBridgePort
        val cfg = RelayConfigStore(appCtx).loadConnectionConfig()
        if (port <= 0 || cfg.authToken.isBlank()) {
            upgradeInFlight.set(false)
            return JSONObject().put("ok", false).put("error", "本地代理或鉴权未就绪，请稍后重试")
        }

        // Guard against gateway tearing down the old connect tunnel & broadcasting
        // `adb_session_updated(revoked: upgraded_to_pair)` BEFORE HTTP 200 arrives.
        upgradingFromSessionId = targetSid

        workerExecutor.execute {
            try {
                val reqBody = JSONObject()
                    .put("session_id", targetSid)
                    .put("reason", "adb_key_expired")
                val httpReq = Request.Builder()
                    .url("http://127.0.0.1:$port/api/v1/adb/upgrade-to-pair")
                    .header("Authorization", "Bearer ${cfg.authToken}")
                    .post(reqBody.toString().toRequestBody(JSON_MEDIA_TYPE))
                    .build()

                val call = httpClient.newCall(httpReq)
                synchronized(runtimeLock) {
                    if (upgradingFromSessionId != targetSid) {
                        call.cancel()
                        throw IllegalStateException("会话已被手动断开")
                    }
                    activeUpgradeCall = call
                }

                val respJson = try {
                    call.execute().use { resp ->
                        val raw = resp.body?.string().orEmpty()
                        val parsed = try {
                            if (raw.isNotBlank()) JSONObject(raw) else JSONObject()
                        } catch (_: Throwable) {
                            JSONObject()
                        }
                        if (!resp.isSuccessful || !parsed.optBoolean("ok", resp.isSuccessful)) {
                            val errCode = parsed.optString("error_code", "")
                            val errMsg = when {
                                resp.code == 404 && errCode.isEmpty() -> "电脑端网关版本偏旧，请先升级底座后重试，或请电脑直接发起配对申请"
                                errCode == "ADB_ALREADY_UPGRADED" -> "该会话已升级为配对模式，请查看配对弹窗"
                                else -> parsed.optString("error_message", "").ifBlank { "网关返回 HTTP ${resp.code}" }
                            }
                            throw IllegalStateException(errMsg)
                        }
                        parsed
                    }
                } finally {
                    synchronized(runtimeLock) {
                        if (activeUpgradeCall === call) {
                            activeUpgradeCall = null
                        }
                    }
                }

                if (upgradingFromSessionId != targetSid) {
                    throw IllegalStateException("会话已被手动断开")
                }

                val data = respJson.optJSONObject("data") ?: throw IllegalStateException("网关未返回升级会话数据")
                val authReqObj = data.optJSONObject("auth_request") ?: data
                // Fail-closed cryptographic verification: never accept unsigned or tampered upgrade payloads
                if (!AdbAuthProtocol.verifyAuthRequestProof(cfg.authToken, authReqObj)) {
                    throw IllegalStateException("升级配对请求签名校验未通过，请升级电脑底座至最新版后重试")
                }
                val parsedPairReq = AdbAuthProtocol.parseAuthRequest(authReqObj)
                    ?: throw IllegalStateException("升级配对请求格式无效")

                // Atomically transition ACTIVE -> PENDING_APPROVAL *before* clearing the upgrade guard
                // and tearing down the old connect tunnel so no stale close event can clobber state.
                val tr = stateMachine.replaceActiveWithUpgradedRequest(targetSid, parsedPairReq)
                if (!tr.ok) {
                    throw IllegalStateException(tr.error ?: "无法切换至配对会话")
                }
                upgradingFromSessionId = null
                teardownTunnelAndTimers()
                cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)

                CatLinkDiagLogger.log(
                    "INFO",
                    "AdbMgr",
                    "Upgraded expired connect session $targetSid -> pair sid=${parsedPairReq.sessionId}"
                )
                schedulePendingExpiry(appCtx, parsedPairReq.sessionId, parsedPairReq.expiresAtMs)
                emitStateChanged(appCtx, emitEvent)

                if (autoArmAndOpenSettings) {
                    val navCtx = callerContextRef.get() ?: appCtx
                    startPairModeAssistAsync(
                        context = navCtx,
                        sessionId = parsedPairReq.sessionId,
                        openSettings = true,
                        emitEvent = emitEvent,
                    )
                } else {
                    showAuthPromptNotification(appCtx, parsedPairReq)
                    refreshDiscoveryAsync(appCtx, emitEvent)
                }
            } catch (t: Throwable) {
                val cancelledByUser = upgradingFromSessionId != targetSid
                if (upgradingFromSessionId == targetSid) {
                    upgradingFromSessionId = null
                }
                if (cancelledByUser) {
                    CatLinkDiagLogger.log("INFO", "AdbMgr", "upgradeActiveSessionToPair aborted by user revoke sid=$targetSid")
                    return@execute
                }
                val msg = t.message?.trim().orEmpty().ifBlank { t.javaClass.simpleName }
                CatLinkDiagLogger.log("WARN", "AdbMgr", "upgradeActiveSessionToPair failed sid=$targetSid: $msg")
                val oldTunnelDead = activeTunnel?.isAlive() != true
                if (oldTunnelDead) {
                    teardownTunnelAndTimers()
                    cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)
                    stateMachine.failActiveUpgradeToIdle(targetSid, "无法一键切换配对：$msg")
                } else {
                    stateMachine.setActiveError(targetSid, "无法一键切换配对：$msg")
                }
                showPairResultAlertNotification(appCtx, "无法一键切换配对", msg)
                emitStateChanged(appCtx, emitEvent)
            } finally {
                if (upgradingFromSessionId == targetSid) {
                    upgradingFromSessionId = null
                }
                upgradeInFlight.set(false)
            }
        }

        return JSONObject()
            .put("ok", true)
            .put("upgrading", true)
            .put("session_id", targetSid)
    }

    fun denyPendingSessionAsync(
        context: Context,
        sessionId: String,
        reason: String = "user_denied",
        emitEvent: ((String) -> Unit)? = null,
    ): JSONObject {
        val appCtx = context.applicationContext
        val targetSid = sessionId.trim().ifBlank { stateMachine.pendingRequest()?.sessionId.orEmpty() }
        val tr = stateMachine.deny(targetSid, reason)
        if (tr.ok) {
            stopPairWatcherOnly()
            cancelPendingTimerOnly()
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = false)
            emitStateChanged(appCtx, emitEvent)
        }

        if (targetSid.isNotEmpty()) {
            val cleanReason = reason.trim().ifBlank { "user_denied" }
            workerExecutor.execute {
                postBridgeJsonBestEffort(
                    context = appCtx,
                    path = "/api/v1/adb/respond",
                    body = JSONObject()
                        .put("session_id", targetSid)
                        .put("decision", "denied")
                        .put("reason", cleanReason),
                )
            }
        }
        return JSONObject()
            .put("ok", tr.ok || targetSid.isNotEmpty())
            .put("status", AdbSessionStatus.IDLE.wireValue)
    }

    fun revokeActiveSessionAsync(
        context: Context,
        sessionId: String = "",
        reason: String = "revoked_by_phone",
        notifyGateway: Boolean = true,
        emitEvent: ((String) -> Unit)? = null,
    ): JSONObject {
        val appCtx = context.applicationContext
        val cleanInputSid = sessionId.trim()
        val effectiveSid = cleanInputSid.ifBlank {
            stateMachine.activeSession()?.sessionId
                ?: stateMachine.connectingRequest()?.sessionId
                ?: stateMachine.pendingRequest()?.sessionId
                ?: ""
        }

        val res = stateMachine.revoke(cleanInputSid, reason)
        if (!res.ok && cleanInputSid.isNotEmpty()) {
            return JSONObject()
                .put("ok", false)
                .put("error", res.error ?: "会话编号不匹配")
                .put("status", stateMachine.currentStatus().wireValue)
        }

        if (res.ok || cleanInputSid.isEmpty()) {
            upgradingFromSessionId = null
        }
        teardownTunnelAndTimers()
        cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)
        emitStateChanged(appCtx, emitEvent)

        if (notifyGateway && (res.ok || effectiveSid.isNotEmpty())) {
            val cleanReason = reason.trim().ifBlank { "revoked_by_phone" }
            workerExecutor.execute {
                val payload = JSONObject().put("reason", cleanReason)
                if (effectiveSid.isNotEmpty()) {
                    payload.put("session_id", effectiveSid)
                }
                postBridgeJsonBestEffort(
                    context = appCtx,
                    path = "/api/v1/adb/revoke",
                    body = payload,
                )
            }
        }
        return JSONObject()
            .put("ok", true)
            .put("status", AdbSessionStatus.IDLE.wireValue)
    }

    fun refreshDiscoveryAsync(
        context: Context,
        emitEvent: ((String) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        if (!discoveryInFlight.compareAndSet(false, true)) return
        workerExecutor.execute {
            try {
                WirelessAdbDiscovery.discoverOnceSync(appCtx)
            } catch (t: Throwable) {
                CatLinkDiagLogger.log("WARN", "AdbMgr", "refreshDiscoveryAsync failed: ${t.javaClass.simpleName}")
            } finally {
                discoveryInFlight.set(false)
                emitStateChanged(appCtx, emitEvent)
            }
        }
    }

    fun getStateJson(context: Context): String {
        val appCtx = context.applicationContext
        if (stateMachine.expirePendingIfNeeded()) {
            stopPairWatcherOnly()
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = false)
        }
        return AdbAuthProtocol.buildSanitizedStateJson(
            status = stateMachine.currentStatus(),
            pending = stateMachine.pendingRequest() ?: stateMachine.connectingRequest(),
            active = stateMachine.activeSession(),
            discoveryJson = WirelessAdbDiscovery.cachedSnapshotJson(appCtx),
            lastError = stateMachine.lastError(),
            updatedAtMs = stateMachine.updatedAtMs(),
            tunnelAlive = activeTunnel?.isAlive() == true,
            pairAssistActive = stateMachine.isPairAssistArmed(),
        )
    }

    fun getActiveSessionSummaryJson(): JSONObject {
        stateMachine.expirePendingIfNeeded()
        val status = stateMachine.currentStatus()
        val active = stateMachine.activeSession()
        return JSONObject()
            .put("status", status.wireValue)
            .put("active", status == AdbSessionStatus.ACTIVE && active != null)
            .put("session_id", active?.sessionId ?: JSONObject.NULL)
            .put("mode", active?.mode ?: JSONObject.NULL)
            .put("requester_machine", active?.requesterMachine ?: JSONObject.NULL)
            .put("relay_node_id", active?.relayNodeId ?: JSONObject.NULL)
            .put("adb_port", active?.adbPort ?: JSONObject.NULL)
            .put("adb_pair_port", active?.adbPairPort ?: JSONObject.NULL)
            .put("expires_at_ms", active?.expiresAtMs ?: JSONObject.NULL)
            .put("tunnel_alive", activeTunnel?.isAlive() == true)
    }

    fun shutdownAll(context: Context) {
        val appCtx = context.applicationContext
        upgradingFromSessionId = null
        teardownTunnelAndTimers()
        stateMachine.reset()
        cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)
        CatLinkDiagLogger.log("INFO", "AdbMgr", "Shutdown all remote ADB sessions and notifications")
    }

    private fun runApprovalConnectFlow(
        appCtx: Context,
        req: AdbAuthProtocol.AdbAuthRequest,
        allowedPorts: Set<Int>,
        resolvedConnectPort: Int?,
        resolvedPairPort: Int?,
        pairCode: String?,
        emitEvent: ((String) -> Unit)?,
    ) {
        val port = RelayPushService.localBridgePort
        val cfg = RelayConfigStore(appCtx).loadConnectionConfig()
        if (port <= 0 || cfg.authToken.isBlank()) {
            stateMachine.failConnecting(req.sessionId, "本地代理或鉴权未就绪，请稍后重试")
            emitStateChanged(appCtx, emitEvent)
            return
        }

        val tunnel = AdbReverseRelayTunnel(allowedPorts)
        val mounted = synchronized(runtimeLock) {
            if (stateMachine.connectingRequest()?.sessionId != req.sessionId) {
                false
            } else {
                val prev = activeTunnel
                activeTunnel = tunnel
                try {
                    prev?.close()
                } catch (_: Exception) {
                }
                true
            }
        }
        if (!mounted) {
            try {
                tunnel.close()
            } catch (_: Exception) {
            }
            return
        }

        try {
            // Phase 1: Register host role on first reachable pinned relay node without blocking on pair reply
            val selectedNodeId = tunnel.connectAndRegisterHost(
                nodes = req.relayNodes,
                defaultSni = req.relaySni,
                ticket = req.ticket,
                connectTimeoutMs = 8_000,
            )

            if (stateMachine.connectingRequest()?.sessionId != req.sessionId) {
                throw IllegalStateException("会话已被取消")
            }

            // Phase 2A: Concurrently await pairing reply & start forwarding loops
            val pairFuture = CompletableFuture<Boolean>()
            workerExecutor.execute {
                try {
                    tunnel.awaitPairedAndStartLoops(pairTimeoutMs = 32_000) { closeReason ->
                        onActiveTunnelClosed(appCtx, req.sessionId, tunnel, closeReason)
                    }
                    pairFuture.complete(true)
                } catch (t: Throwable) {
                    pairFuture.completeExceptionally(t)
                }
            }

            // Phase 2B: Immediately notify gateway to dial client role on selectedNodeId
            val proposedExpiresAtMs = System.currentTimeMillis() + req.durationSec * 1000L
            val respondBody = JSONObject()
                .put("session_id", req.sessionId)
                .put("decision", "approved")
                .put("relay_node_id", selectedNodeId)
                .put("expires_at_ms", proposedExpiresAtMs)
            if (resolvedConnectPort != null) respondBody.put("adb_port", resolvedConnectPort)
            if (resolvedPairPort != null) respondBody.put("adb_pair_port", resolvedPairPort)
            // Transient one-shot pair_code: never logged, never persisted, never exposed to WebView
            if (req.mode == "pair" && !pairCode.isNullOrEmpty()) {
                respondBody.put("pair_code", pairCode)
            }

            val httpReq = Request.Builder()
                .url("http://127.0.0.1:$port/api/v1/adb/respond")
                .header("Authorization", "Bearer ${cfg.authToken}")
                .post(respondBody.toString().toRequestBody(JSON_MEDIA_TYPE))
                .build()

            val call = httpClient.newCall(httpReq)
            synchronized(runtimeLock) {
                if (stateMachine.connectingRequest()?.sessionId != req.sessionId) {
                    call.cancel()
                    throw IllegalStateException("会话已被取消")
                }
                activeRespondCall = call
            }
            val respJson: JSONObject = try {
                call.execute().use { resp ->
                    val rawBody = resp.body?.string().orEmpty()
                    val parsed = try {
                        if (rawBody.isNotBlank()) JSONObject(rawBody) else JSONObject()
                    } catch (_: Throwable) {
                        JSONObject()
                    }
                    if (!resp.isSuccessful || !parsed.optBoolean("ok", resp.isSuccessful)) {
                        val errMsg = parsed.optString("error_message", "")
                            .ifBlank { parsed.optString("error", "") }
                            .ifBlank { "网关返回 HTTP ${resp.code}" }
                        throw IllegalStateException(errMsg)
                    }
                    parsed
                }
            } finally {
                synchronized(runtimeLock) {
                    if (activeRespondCall === call) {
                        activeRespondCall = null
                    }
                }
            }

            val pairedOk = pairFuture.get(35, TimeUnit.SECONDS)
            if (!pairedOk) {
                throw IllegalStateException("中继隧道配对未完成")
            }

            val respData = respJson.optJSONObject("data")
            val connectedAtMs = System.currentTimeMillis()
            val serverExpiresAtMs = respData?.optLong("expires_at_ms", 0L) ?: 0L
            val effectiveExpiresAtMs = if (serverExpiresAtMs > connectedAtMs) {
                minOf(proposedExpiresAtMs, serverExpiresAtMs)
            } else {
                proposedExpiresAtMs
            }
            val boundLocalPort = respData?.optInt("local_port", 0)?.takeIf { it > 0 }
            val boundPairLocalPort = respData?.optInt("pair_local_port", 0)?.takeIf { it > 0 }

            val autoConnectObj = respData?.optJSONObject("auto_connect")
            val autoPairObj = respData?.optJSONObject("auto_pair")
            var autoConnected: Boolean? = null
            var keyExpiredNeedPair = false
            var autoPaired: Boolean? = null
            var statusHint: String? = null

            if (autoConnectObj != null && autoConnectObj.optBoolean("attempted", false)) {
                val acConnected = autoConnectObj.optBoolean("connected", false)
                val acLikelyExpired = autoConnectObj.optBoolean("likely_key_expired", false)
                autoConnected = acConnected
                if (acLikelyExpired && !acConnected) {
                    keyExpiredNeedPair = true
                    statusHint = "旧无线调试授权已过期（超过 7 天未连），点「一键重新配对」即可免切屏修复"
                } else if (acConnected) {
                    statusHint = "已自动连接并验证就绪"
                }
            }
            if (autoPairObj != null && autoPairObj.optBoolean("attempted", false)) {
                val apPaired = autoPairObj.optBoolean("paired", false)
                val apConnected = autoPairObj.optBoolean("connected", false)
                autoPaired = apPaired
                if (apPaired) {
                    autoConnected = apConnected
                    statusHint = if (apConnected) {
                        "无线配对成功并已自动连接就绪"
                    } else {
                        "无线配对成功 · 电脑端可立即连接"
                    }
                } else {
                    val apErr = autoPairObj.optString("error", "").trim()
                    statusHint = if (apErr.isNotEmpty()) {
                        "自动配对未通过（$apErr），请核对 6 位配对码并保持系统配对弹窗不关闭"
                    } else {
                        "自动配对未通过，请确认 6 位配对码正确且系统配对弹窗未关闭"
                    }
                }
            }

            val activeSession = ActiveAdbSession(
                sessionId = req.sessionId,
                requesterMachine = req.requesterMachine,
                purpose = req.purpose,
                mode = req.mode,
                adbPort = resolvedConnectPort,
                adbPairPort = resolvedPairPort,
                relayNodeId = selectedNodeId,
                connectedAtMs = connectedAtMs,
                expiresAtMs = effectiveExpiresAtMs,
                localPort = boundLocalPort,
                pairLocalPort = boundPairLocalPort,
                autoConnected = autoConnected,
                keyExpiredNeedPair = keyExpiredNeedPair,
                autoPaired = autoPaired,
                statusHint = statusHint,
            )

            val markRes = stateMachine.markActive(activeSession)
            if (!markRes.ok) {
                releaseTunnelIfSame(tunnel)
                tunnel.close()
                emitStateChanged(appCtx, emitEvent)
                return
            }

            scheduleActiveExpiry(appCtx, req.sessionId, effectiveExpiresAtMs)
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = false)
            showActiveSessionNotification(appCtx, activeSession)
            emitStateChanged(appCtx, emitEvent)
            CatLinkDiagLogger.log(
                "INFO",
                "AdbMgr",
                "ADB session ACTIVE sid=${req.sessionId} node=$selectedNodeId ports=$allowedPorts autoPaired=$autoPaired autoConnected=$autoConnected keyExpired=$keyExpiredNeedPair"
            )
        } catch (t: Throwable) {
            val msg = t.message?.trim().orEmpty().ifBlank { t.javaClass.simpleName }
            CatLinkDiagLogger.log("WARN", "AdbMgr", "ADB approval failed sid=${req.sessionId}: $msg")
            // Record failure BEFORE closing the tunnel so onActiveTunnelClosed never clobbers lastError
            stateMachine.failConnecting(req.sessionId, "无线调试建链失败：$msg")
            releaseTunnelIfSame(tunnel)
            try {
                tunnel.close()
            } catch (_: Exception) {
            }
            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = true)
            if (!pairCode.isNullOrEmpty()) {
                showPairResultAlertNotification(appCtx, "无线配对失败", msg)
            }
            emitStateChanged(appCtx, emitEvent)
        }
    }

    private fun onActiveTunnelClosed(
        appCtx: Context,
        sessionId: String,
        tunnel: AdbReverseRelayTunnel,
        reason: String,
    ) {
        releaseTunnelIfSame(tunnel)
        if (sessionId.isNotEmpty() && sessionId == upgradingFromSessionId) {
            CatLinkDiagLogger.log("INFO", "AdbMgr", "Old connect tunnel closed during in-flight upgrade sid=$sessionId reason=$reason")
            return
        }
        // Only tear down ACTIVE sessions here; CONNECTING failures are reported by runApprovalConnectFlow
        if (stateMachine.currentStatus() != AdbSessionStatus.ACTIVE) return
        val res = stateMachine.revoke(sessionId, reason)
        if (res.ok) {
            cancelActiveTimerOnly()
            cancelNotifications(appCtx, cancelPrompt = false, cancelActive = true)
            CatLinkDiagLogger.log("INFO", "AdbMgr", "ADB tunnel closed sid=$sessionId reason=$reason")
            emitStateChanged(appCtx, null)
        }
    }

    private fun schedulePendingExpiry(appCtx: Context, sessionId: String, expiresAtMs: Long) {
        val delayMs = (expiresAtMs - System.currentTimeMillis() + 250L).coerceAtLeast(1_000L)
        synchronized(runtimeLock) {
            pendingExpiryFuture?.cancel(false)
            pendingExpiryFuture = try {
                timerScheduler.schedule(
                    {
                        if (stateMachine.expirePendingIfNeeded()) {
                            stopPairWatcherOnly()
                            cancelNotifications(appCtx, cancelPrompt = true, cancelActive = false)
                            CatLinkDiagLogger.log("INFO", "AdbMgr", "Pending ADB approval expired sid=$sessionId")
                            emitStateChanged(appCtx, null)
                        } else {
                            val stillPending = stateMachine.pendingRequest()
                            if (stillPending != null && stillPending.sessionId == sessionId && stillPending.expiresAtMs > 0L) {
                                schedulePendingExpiry(appCtx, sessionId, stillPending.expiresAtMs)
                            }
                        }
                    },
                    delayMs,
                    TimeUnit.MILLISECONDS,
                )
            } catch (_: Throwable) {
                null
            }
        }
    }

    private fun scheduleActiveExpiry(appCtx: Context, sessionId: String, expiresAtMs: Long) {
        val delayMs = (expiresAtMs - System.currentTimeMillis()).coerceAtLeast(1_000L)
        synchronized(runtimeLock) {
            activeExpiryFuture?.cancel(false)
            activeExpiryFuture = try {
                timerScheduler.schedule(
                    {
                        revokeActiveSessionAsync(
                            context = appCtx,
                            sessionId = sessionId,
                            reason = "duration_expired",
                            notifyGateway = true,
                            emitEvent = null,
                        )
                    },
                    delayMs,
                    TimeUnit.MILLISECONDS,
                )
            } catch (_: Throwable) {
                null
            }
        }
    }

    private fun cancelPendingTimerOnly() {
        synchronized(runtimeLock) {
            pendingExpiryFuture?.cancel(false)
            pendingExpiryFuture = null
        }
    }

    private fun cancelActiveTimerOnly() {
        synchronized(runtimeLock) {
            activeExpiryFuture?.cancel(false)
            activeExpiryFuture = null
        }
    }

    private fun releaseTunnelIfSame(tunnel: AdbReverseRelayTunnel) {
        synchronized(runtimeLock) {
            if (activeTunnel === tunnel) {
                activeTunnel = null
            }
        }
    }

    private fun stopPairWatcherOnly() {
        val watcherToClose: Closeable?
        synchronized(runtimeLock) {
            watcherToClose = activePairWatcher
            activePairWatcher = null
        }
        try {
            watcherToClose?.close()
        } catch (_: Throwable) {
        }
    }

    private fun teardownTunnelAndTimers() {
        val tunnelToClose: AdbReverseRelayTunnel?
        val callToCancel: Call?
        val upgradeCallToCancel: Call?
        val watcherToClose: Closeable?
        synchronized(runtimeLock) {
            pendingExpiryFuture?.cancel(false)
            pendingExpiryFuture = null
            activeExpiryFuture?.cancel(false)
            activeExpiryFuture = null
            tunnelToClose = activeTunnel
            activeTunnel = null
            callToCancel = activeRespondCall
            activeRespondCall = null
            upgradeCallToCancel = activeUpgradeCall
            activeUpgradeCall = null
            watcherToClose = activePairWatcher
            activePairWatcher = null
        }
        try {
            watcherToClose?.close()
        } catch (_: Throwable) {
        }
        try {
            upgradeCallToCancel?.cancel()
        } catch (_: Exception) {
        }
        try {
            callToCancel?.cancel()
        } catch (_: Exception) {
        }
        try {
            tunnelToClose?.close()
        } catch (_: Exception) {
        }
    }

    private fun showAuthPromptNotification(context: Context, req: AdbAuthProtocol.AdbAuthRequest) {
        try {
            RelayPushService.ensureNotificationChannels(context)
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN_ADB_PROMPT, true)
                putExtra(EXTRA_ADB_SESSION_ID, req.sessionId)
            }
            val openPi = PendingIntent.getActivity(
                context,
                NOTIF_ID_ADB_PROMPT,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val denyIntent = Intent(context, RelayPushService::class.java).apply {
                action = ACTION_ADB_DENY
                putExtra(EXTRA_ADB_SESSION_ID, req.sessionId)
            }
            val denyPi = PendingIntent.getService(
                context,
                NOTIF_ID_ADB_PROMPT + 100,
                denyIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val bodyText = "来自 ${req.requesterMachine} 的无线调试请求：${req.purpose}"
            // Security invariant: never provide a one-tap Approve action in the notification shade
            val notif = NotificationCompat.Builder(context, CatLinkNativeHelpers.CHANNEL_ADB_AUTH)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle("无线调试授权请求")
                .setContentText(bodyText)
                .setStyle(NotificationCompat.BigTextStyle().bigText(bodyText))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(false)
                .setContentIntent(openPi)
                .addAction(0, "拒绝", denyPi)
                .build()
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID_ADB_PROMPT, notif)
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "showAuthPromptNotification failed: ${t.javaClass.simpleName}")
        }
    }

    private fun showActiveSessionNotification(context: Context, session: ActiveAdbSession) {
        try {
            RelayPushService.ensureNotificationChannels(context)
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN_ADB_PROMPT, true)
                putExtra(EXTRA_ADB_SESSION_ID, session.sessionId)
            }
            val openPi = PendingIntent.getActivity(
                context,
                NOTIF_ID_ADB_ACTIVE,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val revokeIntent = Intent(context, RelayPushService::class.java).apply {
                action = ACTION_ADB_REVOKE
                putExtra(EXTRA_ADB_SESSION_ID, session.sessionId)
            }
            val revokePi = PendingIntent.getService(
                context,
                NOTIF_ID_ADB_ACTIVE + 100,
                revokeIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val titleText = when {
                session.keyExpiredNeedPair -> "无线调试旧授权已过期（点击一键重配）"
                session.autoPaired == false -> "无线调试自动配对未通过"
                session.autoPaired == true && session.autoConnected == true -> "无线调试已自动配对并连接"
                session.autoPaired == true -> "无线配对已完成 · 电脑可连接"
                else -> "无线调试（ADB）已连接"
            }
            val bodyText = session.statusHint?.takeIf { it.isNotBlank() }
                ?: "已授权 ${session.requesterMachine} · 到期自动断开"
            val channelId = if (session.keyExpiredNeedPair || session.autoPaired == false) {
                CatLinkNativeHelpers.CHANNEL_ADB_AUTH
            } else {
                CatLinkNativeHelpers.CHANNEL_ADB_ACTIVE
            }
            val notifBuilder = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(titleText)
                .setContentText(bodyText)
                .setStyle(NotificationCompat.BigTextStyle().bigText(bodyText))
                .setOngoing(true)
                .setOnlyAlertOnce(!session.keyExpiredNeedPair && session.autoPaired != false)
                .setUsesChronometer(true)
                .setChronometerCountDown(true)
                .setWhen(session.expiresAtMs)
                .setContentIntent(openPi)
                .addAction(0, "立即断开", revokePi)
            if (session.keyExpiredNeedPair) {
                notifBuilder.setPriority(NotificationCompat.PRIORITY_HIGH)
            }
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID_ADB_ACTIVE, notifBuilder.build())
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "showActiveSessionNotification failed: ${t.javaClass.simpleName}")
        }
    }

    private fun showPairAssistNotification(
        context: Context,
        req: AdbAuthProtocol.AdbAuthRequest,
        discoveredPairPort: Int?,
        errorHint: String?,
        alertUser: Boolean,
    ) {
        try {
            RelayPushService.ensureNotificationChannels(context)
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN_ADB_PROMPT, true)
                putExtra(EXTRA_ADB_SESSION_ID, req.sessionId)
            }
            val openPi = PendingIntent.getActivity(
                context,
                NOTIF_ID_ADB_PAIR_INPUT,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val denyIntent = Intent(context, RelayPushService::class.java).apply {
                action = ACTION_ADB_DENY
                putExtra(EXTRA_ADB_SESSION_ID, req.sessionId)
            }
            val denyPi = PendingIntent.getService(
                context,
                NOTIF_ID_ADB_PAIR_INPUT + 101,
                denyIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val title = if (discoveredPairPort != null) {
                "已发现配对端口 :$discoveredPairPort · 直接输入 6 位配对码"
            } else {
                "正在等待无线调试配对弹窗…"
            }
            val body = when {
                !errorHint.isNullOrBlank() -> errorHint
                discoveredPairPort != null -> "停留在系统配对弹窗别切走，直接点下方输入 6 位配对码即可自动配对并连通电脑"
                else -> "请点击「无线调试 → 使用配对码配对设备」并停留在弹窗别切走，发现端口后将立刻弹出输入框"
            }

            val builder = NotificationCompat.Builder(
                context,
                if (alertUser) CatLinkNativeHelpers.CHANNEL_ADB_AUTH else CatLinkNativeHelpers.CHANNEL_ADB_ACTIVE,
            )
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setOngoing(true)
                .setOnlyAlertOnce(!alertUser)
                .setPriority(if (alertUser) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
                .setContentIntent(openPi)

            if (discoveredPairPort != null) {
                val remoteInput = RemoteInput.Builder(EXTRA_ADB_PAIR_CODE_KEY)
                    .setLabel("输入屏幕上的 6 位配对码")
                    .build()
                val submitIntent = Intent(context, RelayPushService::class.java).apply {
                    action = ACTION_ADB_SUBMIT_PAIR_CODE
                    putExtra(EXTRA_ADB_SESSION_ID, req.sessionId)
                }
                val mutableFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                } else {
                    PendingIntent.FLAG_UPDATE_CURRENT
                }
                val submitPi = PendingIntent.getService(
                    context,
                    NOTIF_ID_ADB_PAIR_INPUT + 102,
                    submitIntent,
                    mutableFlags,
                )
                val inputAction = NotificationCompat.Action.Builder(0, "输入 6 位配对码", submitPi)
                    .addRemoteInput(remoteInput)
                    .setAllowGeneratedReplies(false)
                    .build()
                builder.addAction(inputAction)
            }
            builder.addAction(0, "取消", denyPi)

            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID_ADB_PAIR_INPUT, builder.build())
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "showPairAssistNotification failed: ${t.javaClass.simpleName}")
        }
    }

    private fun showPairProgressNotification(
        context: Context,
        req: AdbAuthProtocol.AdbAuthRequest,
        pairPort: Int,
    ) {
        try {
            RelayPushService.ensureNotificationChannels(context)
            val notif = NotificationCompat.Builder(context, CatLinkNativeHelpers.CHANNEL_ADB_ACTIVE)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle("正在穿云自动配对并连接…")
                .setContentText("已向 ${req.requesterMachine} 提交配对端口 :$pairPort，几秒后自动连通")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setProgress(0, 0, true)
                .build()
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID_ADB_PAIR_INPUT, notif)
        } catch (_: Throwable) {
        }
    }

    private fun showPairResultAlertNotification(context: Context, title: String, message: String) {
        try {
            RelayPushService.ensureNotificationChannels(context)
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN_ADB_PROMPT, true)
            }
            val openPi = PendingIntent.getActivity(
                context,
                NOTIF_ID_ADB_PAIR_INPUT + 103,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = NotificationCompat.Builder(context, CatLinkNativeHelpers.CHANNEL_ADB_AUTH)
                .setSmallIcon(R.drawable.ic_notif_catlink)
                .setContentTitle(title)
                .setContentText(message)
                .setStyle(NotificationCompat.BigTextStyle().bigText(message))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(openPi)
                .build()
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.notify(NOTIF_ID_ADB_PAIR_INPUT, notif)
        } catch (_: Throwable) {
        }
    }

    private fun cancelNotifications(
        context: Context,
        cancelPrompt: Boolean,
        cancelActive: Boolean,
        cancelPairInput: Boolean = cancelPrompt,
    ) {
        try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (cancelPrompt) nm.cancel(NOTIF_ID_ADB_PROMPT)
            if (cancelPairInput) nm.cancel(NOTIF_ID_ADB_PAIR_INPUT)
            if (cancelActive) nm.cancel(NOTIF_ID_ADB_ACTIVE)
        } catch (_: Throwable) {
        }
    }

    private fun postBridgeJsonBestEffort(context: Context, path: String, body: JSONObject) {
        try {
            val port = RelayPushService.localBridgePort
            if (port <= 0) return
            val cfg = RelayConfigStore(context).loadConnectionConfig()
            if (cfg.authToken.isBlank()) return
            val req = Request.Builder()
                .url("http://127.0.0.1:$port$path")
                .header("Authorization", "Bearer ${cfg.authToken}")
                .post(body.toString().toRequestBody(JSON_MEDIA_TYPE))
                .build()
            httpClient.newCall(req).execute().use { resp ->
                CatLinkDiagLogger.log("INFO", "AdbMgr", "POST $path -> HTTP ${resp.code}")
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "POST $path failed: ${t.javaClass.simpleName}")
        }
    }

    private fun emitStateChanged(context: Context, emitEvent: ((String) -> Unit)?) {
        try {
            val stateRaw = getStateJson(context)
            val frame = """{"type":"adb_state_changed","data":$stateRaw}"""
            if (emitEvent != null) {
                emitEvent.invoke(frame)
            } else {
                RelayPushService.broadcastRealtimeEvent(frame)
            }
        } catch (t: Throwable) {
            CatLinkDiagLogger.log("WARN", "AdbMgr", "emitStateChanged failed: ${t.javaClass.simpleName}")
        }
    }
}
