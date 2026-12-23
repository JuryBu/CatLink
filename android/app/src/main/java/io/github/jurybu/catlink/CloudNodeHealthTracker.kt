package io.github.jurybu.catlink

import java.net.NoRouteToHostException
import java.net.UnknownHostException
import java.util.Locale

data class CloudSwitchDecision(
    val shouldSwitch: Boolean,
    val targetIndex: Int,
    val targetNodeKey: String,
    val reason: String,
    val quarantinedNodeKey: String = "",
    val quarantineDurationMs: Long = 0L,
)

/**
 * Pure Kotlin per-node health, asymmetric-blackhole quarantine, and empty-cloud failover tracker
 * for the Android 5G cloud-array transport.
 *
 * Zero Android dependencies so all asymmetric split-brain, anti-ping-pong, and connGen-guard
 * invariants are deterministically verified in JVM JUnit tests.
 */
class CloudNodeHealthTracker(
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
    private val baseQuarantineMs: Long = DEFAULT_BASE_QUARANTINE_MS,
    private val maxQuarantineMs: Long = DEFAULT_MAX_QUARANTINE_MS,
    private val emptyProbeCooldownMs: Long = DEFAULT_EMPTY_PROBE_COOLDOWN_MS,
    private val rpcTimeoutTripThreshold: Int = DEFAULT_RPC_TIMEOUT_TRIP_THRESHOLD,
) {
    private class NodeHealthState {
        var quarantineUntilMs: Long = 0L
        var quarantineStrikes: Int = 0
        var emptyProbeCooldownUntilMs: Long = 0L
    }

    private val lock = Any()
    private val states = LinkedHashMap<String, NodeHealthState>()

    private var activeConnGen: Long = 0L
    private var activeNodeKey: String = ""
    private var switchedConnGen: Long = 0L
    private var consecutiveRpcTimeoutsOnConn: Int = 0
    private var hadBusinessSuccessOnConn: Boolean = false

    fun endpointKey(ep: RelayEndpoint, resolvedNodeId: String? = null): String {
        return Companion.endpointKey(ep, resolvedNodeId)
    }

    /**
     * Immediately invalidates the previous connection generation on disconnect or handshake start
     * so delayed timeout callbacks from a closed cloud socket can NEVER kill a newer socket
     * currently performing TLS/auth handshake to another cloud node.
     */
    fun invalidateConnection(nextGen: Long) {
        if (nextGen <= 0L) return
        synchronized(lock) {
            if (nextGen < activeConnGen) return
            activeConnGen = nextGen
            activeNodeKey = ""
            consecutiveRpcTimeoutsOnConn = 0
            hadBusinessSuccessOnConn = false
        }
    }

    fun onNewConnection(connGen: Long, nodeKey: String) {
        if (connGen <= 0L) return
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        synchronized(lock) {
            if (connGen < activeConnGen) return
            activeConnGen = connGen
            activeNodeKey = normalized
            consecutiveRpcTimeoutsOnConn = 0
            hadBusinessSuccessOnConn = false
        }
    }

    /**
     * Records a direct, non-fallback end-to-end PC RPC success on the current cloud connection.
     * Clears both the consecutive RPC timeout counter and any prior quarantine strikes on this node.
     */
    fun onBusinessSuccess(connGen: Long, nodeKey: String) {
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        synchronized(lock) {
            if (connGen > 0L && connGen == activeConnGen) {
                consecutiveRpcTimeoutsOnConn = 0
                hadBusinessSuccessOnConn = true
            }
            if (normalized.isNotEmpty()) {
                val st = states[normalized]
                if (st != null) {
                    st.quarantineUntilMs = 0L
                    st.quarantineStrikes = 0
                    st.emptyProbeCooldownUntilMs = 0L
                }
            }
        }
    }

    /**
     * Records a cloud-direct frame success (e.g. 0x20 BUNDLE_UPLOAD_INIT / 0x22 BUNDLE_COMPLETE).
     * Intentionally does NOT reset [consecutiveRpcTimeoutsOnConn] or [hadBusinessSuccessOnConn]:
     * in an asymmetric split-brain (phone->cloud OK, PC->cloud stalled), 0x20/0x22 succeed locally
     * on the cloud node while end-to-end PC RPCs (such as import-bundle) still time out.
     */
    fun onCloudDirectFrameSuccess(connGen: Long, nodeKey: String) {
        if (connGen <= 0L) return
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        synchronized(lock) {
            if (connGen < activeConnGen || normalized.isEmpty()) return
            // No-op on RPC counters by design; only proves phone->cloud frame I/O is alive.
        }
    }

    fun onOnlinePeersObserved(connGen: Long, nodeKey: String, onlineCount: Int) {
        if (onlineCount <= 0) return
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        synchronized(lock) {
            if (connGen > 0L && connGen < activeConnGen) return
            if (normalized.isNotEmpty()) {
                val st = states[normalized]
                if (st != null) {
                    st.emptyProbeCooldownUntilMs = 0L
                }
            }
        }
    }

    /**
     * Direct cloud-node frame timeouts (0x20 BUNDLE_UPLOAD_INIT, 0x22 BUNDLE_COMPLETE, 0x23 download)
     * do not depend on the home PC. A single timeout indicates the current cloud node or phone->cloud
     * data path is stalled; quarantine it immediately and switch to another healthy node if available.
     */
    fun recordCloudDirectFrameTimeout(
        connGen: Long,
        nodeKey: String,
        endpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String> = emptyMap(),
        opLabel: String = "cloud_frame",
    ): CloudSwitchDecision {
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        val now = nowMsProvider()
        synchronized(lock) {
            if (connGen <= 0L || connGen != activeConnGen || switchedConnGen == connGen) {
                return noSwitch("stale_or_already_switched")
            }
            val durationMs = if (normalized.isNotEmpty() && endpoints.size > 1) {
                applyQuarantineLocked(normalized, now)
            } else {
                0L
            }
            if (endpoints.size <= 1) {
                return noSwitch("single_endpoint")
            }
            val altIdx = findAlternativeIndexLocked(
                endpoints = endpoints,
                resolvedNodeIds = resolvedNodeIds,
                currentNodeKey = normalized,
                nowMs = now,
                respectEmptyCooldown = false,
            )
            if (altIdx < 0) {
                return CloudSwitchDecision(
                    shouldSwitch = false,
                    targetIndex = -1,
                    targetNodeKey = "",
                    reason = "all_nodes_quarantined",
                    quarantinedNodeKey = normalized,
                    quarantineDurationMs = durationMs,
                )
            }
            switchedConnGen = connGen
            val altKey = keyForEndpoint(endpoints[altIdx], resolvedNodeIds)
            return CloudSwitchDecision(
                shouldSwitch = true,
                targetIndex = altIdx,
                targetNodeKey = altKey,
                reason = "cloud_frame_timeout:$opLabel",
                quarantinedNodeKey = normalized,
                quarantineDurationMs = durationMs,
            )
        }
    }

    /**
     * Business RPC timeouts (GET /messages, GET /directory, POST /import-bundle, POST /export-bundle).
     * Trips immediately when:
     * - Multiple distinct online PCs timed out on the same cloud within one read call
     *   ([exhaustedAllOnlinePeers] && [attemptedPeerCount] >= 2), or
     * - A long critical write/import operation timed out ([singleLongOpTrip], e.g. import-bundle), or
     * - A directed online-target write/RPC timed out on a fresh connection with zero prior PC replies
     *   ([immediateIfNoPriorSuccess] && !hadBusinessSuccessOnConn), or
     * - Consecutive RPC timeouts on the active connection reach [rpcTimeoutTripThreshold] (default 2).
     *
     * Never ping-pongs when every alternative cloud is already quarantined.
     */
    fun recordRpcTimeout(
        connGen: Long,
        nodeKey: String,
        attemptedPeerCount: Int,
        exhaustedAllOnlinePeers: Boolean,
        endpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String> = emptyMap(),
        rpcLabel: String = "rpc",
        immediateIfNoPriorSuccess: Boolean = false,
        singleLongOpTrip: Boolean = false,
    ): CloudSwitchDecision {
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        val now = nowMsProvider()
        synchronized(lock) {
            if (connGen <= 0L || connGen != activeConnGen || switchedConnGen == connGen) {
                return noSwitch("stale_or_already_switched")
            }
            consecutiveRpcTimeoutsOnConn += 1
            val multiPeerExhausted = exhaustedAllOnlinePeers && attemptedPeerCount >= 2
            val freshConnDirectedTrip = immediateIfNoPriorSuccess && !hadBusinessSuccessOnConn
            val shouldTrip = multiPeerExhausted ||
                singleLongOpTrip ||
                freshConnDirectedTrip ||
                consecutiveRpcTimeoutsOnConn >= rpcTimeoutTripThreshold
            if (!shouldTrip) {
                return noSwitch("below_threshold:$consecutiveRpcTimeoutsOnConn/$rpcTimeoutTripThreshold")
            }
            if (endpoints.size <= 1) {
                return noSwitch("single_endpoint")
            }
            val durationMs = if (normalized.isNotEmpty()) {
                applyQuarantineLocked(normalized, now)
            } else {
                0L
            }
            val altIdx = findAlternativeIndexLocked(
                endpoints = endpoints,
                resolvedNodeIds = resolvedNodeIds,
                currentNodeKey = normalized,
                nowMs = now,
                respectEmptyCooldown = false,
            )
            if (altIdx < 0) {
                return CloudSwitchDecision(
                    shouldSwitch = false,
                    targetIndex = -1,
                    targetNodeKey = "",
                    reason = "all_nodes_quarantined",
                    quarantinedNodeKey = normalized,
                    quarantineDurationMs = durationMs,
                )
            }
            switchedConnGen = connGen
            val altKey = keyForEndpoint(endpoints[altIdx], resolvedNodeIds)
            val triggerTag = when {
                multiPeerExhausted -> "rpc_multi_peer_timeout"
                singleLongOpTrip -> "rpc_long_op_timeout"
                freshConnDirectedTrip -> "rpc_fresh_conn_timeout"
                else -> "rpc_consecutive_timeout"
            }
            return CloudSwitchDecision(
                shouldSwitch = true,
                targetIndex = altIdx,
                targetNodeKey = altKey,
                reason = "$triggerTag:$rpcLabel",
                quarantinedNodeKey = normalized,
                quarantineDurationMs = durationMs,
            )
        }
    }

    /**
     * Evaluates whether a cloud reporting 0 online bridges after the short probe window should
     * failover to another unprobed, healthy cloud node.
     *
     * When all home PCs are genuinely offline, each cloud is probed once and enters the 90s empty
     * cooldown so the phone parks quietly on one socket without draining battery.
     */
    fun evaluateEmptyCloudFailover(
        connGen: Long,
        nodeKey: String,
        onlineBridgeCount: Int,
        endpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String> = emptyMap(),
    ): CloudSwitchDecision {
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        val now = nowMsProvider()
        synchronized(lock) {
            if (onlineBridgeCount > 0) {
                if (normalized.isNotEmpty()) {
                    states[normalized]?.emptyProbeCooldownUntilMs = 0L
                }
                return noSwitch("bridges_online")
            }
            if (connGen <= 0L || connGen != activeConnGen || switchedConnGen == connGen) {
                return noSwitch("stale_or_already_switched")
            }
            if (endpoints.size <= 1) {
                return noSwitch("single_endpoint")
            }
            if (normalized.isNotEmpty()) {
                val st = states.getOrPut(normalized) { NodeHealthState() }
                st.emptyProbeCooldownUntilMs = now + emptyProbeCooldownMs
            }
            val altIdx = findAlternativeIndexLocked(
                endpoints = endpoints,
                resolvedNodeIds = resolvedNodeIds,
                currentNodeKey = normalized,
                nowMs = now,
                respectEmptyCooldown = true,
            )
            if (altIdx < 0) {
                return noSwitch("all_nodes_empty_or_quarantined")
            }
            switchedConnGen = connGen
            val altKey = keyForEndpoint(endpoints[altIdx], resolvedNodeIds)
            return CloudSwitchDecision(
                shouldSwitch = true,
                targetIndex = altIdx,
                targetNodeKey = altKey,
                reason = "empty_cloud_probe",
                quarantinedNodeKey = normalized,
                quarantineDurationMs = emptyProbeCooldownMs,
            )
        }
    }

    /**
     * Picks the best endpoint index for reconnects:
     * - When [preferAdvance] is false (network change, foreground resume, local ENETUNREACH):
     *   prefers the earliest unquarantined endpoint so transient local network outages never
     *   bump the client away from a healthy primary node onto a degraded fallback.
     * - When [preferAdvance] is true (manual reconnect or transport failure):
     *   skips [currentNodeKey] (if provided) and picks the next unquarantined endpoint in ring order;
     *   if all alternatives are quarantined, chooses the alternative whose quarantine expires earliest.
     */
    fun pickPreferredEndpointIndex(
        endpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String> = emptyMap(),
        currentIndex: Int = 0,
        currentNodeKey: String = "",
        preferAdvance: Boolean = false,
    ): Int {
        if (endpoints.isEmpty()) return 0
        if (endpoints.size == 1) return 0
        val now = nowMsProvider()
        val safeCurIdx = ((currentIndex % endpoints.size) + endpoints.size) % endpoints.size
        val normalizedCurKey = currentNodeKey.trim().lowercase(Locale.ROOT)
        synchronized(lock) {
            if (!preferAdvance) {
                for (i in endpoints.indices) {
                    val key = keyForEndpoint(endpoints[i], resolvedNodeIds)
                    if (!isQuarantinedLocked(key, now)) {
                        return i
                    }
                }
                val earliest = earliestQuarantineExpiryIndexLocked(endpoints, resolvedNodeIds, excludeKey = "")
                return if (earliest >= 0) earliest else 0
            }

            // Ring scan starting right after currentIndex, preferring unquarantined nodes != currentNodeKey
            for (offset in 1..endpoints.size) {
                val idx = (safeCurIdx + offset) % endpoints.size
                val key = keyForEndpoint(endpoints[idx], resolvedNodeIds)
                if (normalizedCurKey.isNotEmpty() && key == normalizedCurKey) continue
                if (!isQuarantinedLocked(key, now)) {
                    return idx
                }
            }
            // All other nodes quarantined: pick the alternative with earliest quarantine expiry
            val fallbackAlt = earliestQuarantineExpiryIndexLocked(endpoints, resolvedNodeIds, excludeKey = normalizedCurKey)
            return if (fallbackAlt >= 0) fallbackAlt else (safeCurIdx + 1) % endpoints.size
        }
    }

    fun isQuarantined(nodeKey: String): Boolean {
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        if (normalized.isEmpty()) return false
        val now = nowMsProvider()
        synchronized(lock) {
            return isQuarantinedLocked(normalized, now)
        }
    }

    fun remainingQuarantineMs(nodeKey: String): Long {
        val normalized = nodeKey.trim().lowercase(Locale.ROOT)
        if (normalized.isEmpty()) return 0L
        val now = nowMsProvider()
        synchronized(lock) {
            val st = states[normalized] ?: return 0L
            return (st.quarantineUntilMs - now).coerceAtLeast(0L)
        }
    }

    fun pruneRemovedEndpoints(
        activeEndpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String> = emptyMap(),
    ) {
        val keepKeys = HashSet<String>(activeEndpoints.size * 2)
        for (ep in activeEndpoints) {
            val resolvedKey = keyForEndpoint(ep, resolvedNodeIds)
            if (resolvedKey.isNotEmpty()) keepKeys.add(resolvedKey)
            val rawIdKey = Companion.endpointKey(ep, null)
            if (rawIdKey.isNotEmpty()) keepKeys.add(rawIdKey)
            val urlOnly = normalizeUrl(ep.url)
            if (urlOnly.isNotEmpty()) keepKeys.add("url:$urlOnly")
        }
        synchronized(lock) {
            val iter = states.entries.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                if (entry.key !in keepKeys) {
                    iter.remove()
                }
            }
        }
    }

    fun clearAll() {
        synchronized(lock) {
            states.clear()
            activeConnGen = 0L
            activeNodeKey = ""
            switchedConnGen = 0L
            consecutiveRpcTimeoutsOnConn = 0
            hadBusinessSuccessOnConn = false
        }
    }

    private fun applyQuarantineLocked(nodeKey: String, nowMs: Long): Long {
        val st = states.getOrPut(nodeKey) { NodeHealthState() }
        val nextStrikes = (st.quarantineStrikes + 1).coerceAtMost(4)
        st.quarantineStrikes = nextStrikes
        val multiplier = 1L shl (nextStrikes - 1)
        val duration = (baseQuarantineMs * multiplier).coerceAtMost(maxQuarantineMs)
        st.quarantineUntilMs = maxOf(st.quarantineUntilMs, nowMs + duration)
        return duration
    }

    private fun isQuarantinedLocked(nodeKey: String, nowMs: Long): Boolean {
        if (nodeKey.isEmpty()) return false
        val st = states[nodeKey] ?: return false
        return st.quarantineUntilMs > nowMs
    }

    private fun isInEmptyCooldownLocked(nodeKey: String, nowMs: Long): Boolean {
        if (nodeKey.isEmpty()) return false
        val st = states[nodeKey] ?: return false
        return st.emptyProbeCooldownUntilMs > nowMs
    }

    private fun findAlternativeIndexLocked(
        endpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String>,
        currentNodeKey: String,
        nowMs: Long,
        respectEmptyCooldown: Boolean,
    ): Int {
        var currentIdx = -1
        if (currentNodeKey.isNotEmpty()) {
            for (i in endpoints.indices) {
                if (keyForEndpoint(endpoints[i], resolvedNodeIds) == currentNodeKey) {
                    currentIdx = i
                    break
                }
            }
        }
        val startIdx = if (currentIdx >= 0) currentIdx else 0
        for (offset in 1..endpoints.size) {
            val idx = (startIdx + offset) % endpoints.size
            val key = keyForEndpoint(endpoints[idx], resolvedNodeIds)
            if (currentNodeKey.isNotEmpty() && key == currentNodeKey) continue
            if (isQuarantinedLocked(key, nowMs)) continue
            if (respectEmptyCooldown && isInEmptyCooldownLocked(key, nowMs)) continue
            return idx
        }
        return -1
    }

    private fun earliestQuarantineExpiryIndexLocked(
        endpoints: List<RelayEndpoint>,
        resolvedNodeIds: Map<String, String>,
        excludeKey: String,
    ): Int {
        var bestIdx = -1
        var bestUntil = Long.MAX_VALUE
        for (i in endpoints.indices) {
            val key = keyForEndpoint(endpoints[i], resolvedNodeIds)
            if (excludeKey.isNotEmpty() && key == excludeKey) continue
            val until = states[key]?.quarantineUntilMs ?: 0L
            if (until < bestUntil) {
                bestUntil = until
                bestIdx = i
            }
        }
        return bestIdx
    }

    private fun keyForEndpoint(ep: RelayEndpoint, resolvedNodeIds: Map<String, String>): String {
        val resolved = resolvedNodeIds[ep.url]
        return Companion.endpointKey(ep, resolved)
    }

    private fun noSwitch(reason: String): CloudSwitchDecision {
        return CloudSwitchDecision(
            shouldSwitch = false,
            targetIndex = -1,
            targetNodeKey = "",
            reason = reason,
        )
    }

    companion object {
        const val DEFAULT_BASE_QUARANTINE_MS = 90_000L
        const val DEFAULT_MAX_QUARANTINE_MS = 300_000L
        const val DEFAULT_EMPTY_PROBE_COOLDOWN_MS = 90_000L
        const val DEFAULT_RPC_TIMEOUT_TRIP_THRESHOLD = 2

        fun normalizeUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            if (trimmed.isEmpty()) return ""
            val withScheme = if (
                trimmed.startsWith("http://", true) ||
                trimmed.startsWith("https://", true) ||
                trimmed.startsWith("tls://", true)
            ) {
                trimmed
            } else {
                "https://$trimmed"
            }
            return withScheme.lowercase(Locale.ROOT)
        }

        fun endpointKey(ep: RelayEndpoint, resolvedNodeId: String? = null): String {
            val id = resolvedNodeId?.trim()?.ifBlank { null } ?: ep.nodeId.trim().ifBlank { null }
            if (id != null) return "node:${id.lowercase(Locale.ROOT)}"
            val url = normalizeUrl(ep.url)
            return if (url.isNotEmpty()) "url:$url" else ""
        }

        /**
         * Identifies user-initiated manual reconnect reasons across SettingsPage (`settings_manual`),
         * MainActivity JsBridge (`js_manual`), HistoryErrorCard (`manual_history_retry`), and generic
         * `manual` / `force_reconnect`. System network/lifecycle triggers (`net_available`,
         * `net_changed`, `app_foreground`, `service_resume`) return false so they preserve the
         * healthiest preferred node instead of rotating blindly.
         */
        fun isManualReconnectReason(reason: String?): Boolean {
            val clean = reason?.trim().orEmpty()
            if (clean.isEmpty()) return true
            return clean.equals("manual", ignoreCase = true) ||
                clean.startsWith("manual_", ignoreCase = true) ||
                clean.endsWith("_manual", ignoreCase = true) ||
                clean.equals("force_reconnect", ignoreCase = true)
        }

        /**
         * Identifies local device network-unavailable errors (Wi-Fi/5G handoff, airplane mode,
         * DNS unavailable). Such errors must NOT penalize a healthy cloud node or rotate away
         * from the preferred primary endpoint.
         */
        fun isLocalNetworkUnreachableError(t: Throwable?): Boolean {
            var cur = t
            var depth = 0
            while (cur != null && depth < 8) {
                if (cur is NoRouteToHostException || cur is UnknownHostException) {
                    return true
                }
                val msg = (cur.message ?: "").lowercase(Locale.ROOT)
                if (
                    msg.contains("enetunreach") ||
                    msg.contains("ehostunreach") ||
                    msg.contains("network is unreachable") ||
                    msg.contains("no address associated with hostname") ||
                    msg.contains("eai_nodata") ||
                    msg.contains("eai_noname") ||
                    msg.contains("eai_again")
                ) {
                    return true
                }
                cur = cur.cause
                depth++
            }
            return false
        }
    }
}
