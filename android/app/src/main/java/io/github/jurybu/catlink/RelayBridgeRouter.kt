package io.github.jurybu.catlink

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

/**
 * Online Bridge peer discovered from cloud relay handshake (`0x03 AUTH_OK.online_peers`)
 * and incremental presence broadcasts (`0x08 PEER_PRESENCE`).
 */
data class OnlineBridgePeer(
    val peerId: String,
    val machineId: String,
    val role: String,
    val rpcEntities: Set<String>,
    val isPrimary: Boolean,
    val lastSeenAtMs: Long,
)

/**
 * Route resolution output for an outbound CatLink RPC or attachment request over 5G cloud relay.
 */
sealed class BridgeRouteDecision {
    data class RouteTo(
        val peer: OnlineBridgePeer,
        val targetRpcEntity: String,
        val fallbackPeers: List<OnlineBridgePeer>,
    ) : BridgeRouteDecision()

    data class FallbackLegacy(
        val targetRpcEntity: String = RelayBridgeRouter.LEGACY_RPC_ENTITY,
    ) : BridgeRouteDecision()

    data class OfflineTarget(
        val targetMachine: String,
        val onlineMachines: List<String>,
        val onlinePeers: List<OnlineBridgePeer>,
    ) : BridgeRouteDecision()

    data class NoOnlineBridge(
        val onlineMachines: List<String>,
        val onlinePeers: List<OnlineBridgePeer>,
    ) : BridgeRouteDecision()

    data class InvalidTarget(
        val rawTarget: String,
    ) : BridgeRouteDecision()
}

/**
 * Result returned by presence mutations (`applyAuthOk`, `applyPeerPresence`, `flushExpiredOfflineDebounces`).
 */
data class PresenceApplyResult(
    val accepted: Boolean,
    val generation: Long,
    val authoritative: Boolean,
    val events: List<String> = emptyList(),
    val pendingOfflineDelayMs: Long? = null,
)

/**
 * Pure Kotlin + `org.json` multi-machine Bridge presence tracker and RPC route resolver.
 *
 * Key guarantees:
 * - Zero Android Context dependency; deterministic time injection via [nowMsProvider].
 * - Monotonic [connectionGeneration] guard prevents stale reconnect/1.5s offline debounce callbacks
 *   from polluting a newer connection.
 * - Authoritative presence detection supports `SERVER_HELLO.capabilities` containing
 *   `presence_online_peers_v1` even when `AUTH_OK` omits `online_peers` because all bridges are offline.
 * - Peer table is keyed by `peer_id` (allowing multiple devices per machine in tenant setups),
 *   strictly ignores `role == "cloud_peer"` and non-RPC peers (such as mobile clients).
 * - Target routing strictly separates machine-pinned calls from machine-agnostic failover calls
 *   and never synthesizes RPC entity names from unvalidated headers.
 */
class RelayBridgeRouter(
    private val nowMsProvider: () -> Long = { System.currentTimeMillis() },
    private val offlineDebounceMs: Long = OFFLINE_DEBOUNCE_MS,
    private val tempFailureCooldownMs: Long = DEFAULT_TEMP_FAILURE_COOLDOWN_MS,
) {
    private val connectionGeneration = AtomicLong(0L)
    private val stateLock = Any()

    private var presenceAuthoritative: Boolean = false
    private val peersById = LinkedHashMap<String, OnlineBridgePeer>()
    private val pendingOfflineDeadlines = LinkedHashMap<String, Long>()
    private val tempFailureUntilMs = LinkedHashMap<String, Long>()

    fun currentGeneration(): Long = connectionGeneration.get()

    fun isPresenceAuthoritative(): Boolean = synchronized(stateLock) { presenceAuthoritative }

    /**
     * Advances the monotonic connection generation and resets all live tables for a new primary connection.
     */
    fun beginNewConnection(): Long {
        synchronized(stateLock) {
            val nextGen = connectionGeneration.incrementAndGet()
            peersById.clear()
            pendingOfflineDeadlines.clear()
            tempFailureUntilMs.clear()
            presenceAuthoritative = false
            return nextGen
        }
    }

    /**
     * Advances the monotonic connection generation on disconnect, clearing all peer state and pending debounces
     * so delayed callbacks from the dropped connection are strictly ignored.
     */
    fun onDisconnected(): Long {
        synchronized(stateLock) {
            val nextGen = connectionGeneration.incrementAndGet()
            peersById.clear()
            pendingOfflineDeadlines.clear()
            tempFailureUntilMs.clear()
            presenceAuthoritative = false
            return nextGen
        }
    }

    /**
     * Marks cloud 5G presence as non-authoritative (e.g., when LAN WebSocket takes over presence reporting).
     */
    fun markNonAuthoritative() {
        synchronized(stateLock) {
            presenceAuthoritative = false
        }
    }

    /**
     * Convenience overload accepting the full `0x01 SERVER_HELLO` JSON frame.
     */
    fun applyAuthOk(
        generation: Long,
        serverHelloJson: JSONObject,
        authOkJson: JSONObject,
        source: String = SOURCE_CLOUD_5G,
    ): PresenceApplyResult {
        val caps = extractCapabilities(serverHelloJson)
        return applyAuthOk(generation, caps, authOkJson, source)
    }

    /**
     * Applies the initial peer snapshot from `0x03 AUTH_OK` on the primary connection.
     *
     * Authoritative mode is enabled when either `serverHelloCaps` contains `presence_online_peers_v1`
     * or `authOkJson` explicitly carries the `online_peers` field (handling servers that omit empty lists
     * via `skip_serializing_if = "Vec::is_empty"`).
     */
    fun applyAuthOk(
        generation: Long,
        serverHelloCaps: Collection<String>,
        authOkJson: JSONObject,
        source: String = SOURCE_CLOUD_5G,
    ): PresenceApplyResult {
        synchronized(stateLock) {
            val currentGen = connectionGeneration.get()
            if (generation != currentGen) {
                return PresenceApplyResult(
                    accepted = false,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                )
            }

            val nowMs = nowMsProvider()
            val observedAtMs = authOkJson.optLong("server_time_ms", 0L).takeIf { it > 0L } ?: nowMs
            val isAuth = serverHelloCaps.any { it.trim() == CAP_PRESENCE_ONLINE_PEERS_V1 } ||
                authOkJson.has("online_peers")

            val prevMachines = snapshotOnlineMachinesLocked().toSet()

            presenceAuthoritative = isAuth
            peersById.clear()
            pendingOfflineDeadlines.clear()
            tempFailureUntilMs.clear()

            if (authOkJson.has("online_peers") && !authOkJson.isNull("online_peers")) {
                val peersArr = authOkJson.optJSONArray("online_peers")
                if (peersArr != null) {
                    for (i in 0 until peersArr.length()) {
                        val item = peersArr.optJSONObject(i) ?: continue
                        val parsed = parsePeerObject(item, observedAtMs, fallbackPeer = null) ?: continue
                        peersById[parsed.peerId] = parsed
                    }
                }
            }

            val nextMachines = snapshotOnlineMachinesLocked().toSet()
            val events = buildMachineDiffEventsLocked(
                prevMachines = prevMachines,
                nextMachines = nextMachines,
                observedAtMs = observedAtMs,
                source = source,
            )

            return PresenceApplyResult(
                accepted = true,
                generation = currentGen,
                authoritative = presenceAuthoritative,
                events = events,
                pendingOfflineDelayMs = null,
            )
        }
    }

    /**
     * Applies an incremental `0x08 PEER_PRESENCE` frame.
     *
     * - `online = true`: cancels any pending offline debounce for `peer_id` and updates the table if the peer
     *   is a valid RPC-capable bridge (never admitting `cloud_peer` or mobile peers with empty `rpc_entities`).
     * - `online = false`: schedules a [offlineDebounceMs] debounce window (default 1500ms) instead of immediately
     *   evicting the peer, returning `pendingOfflineDelayMs` so the caller can schedule a timer to invoke
     *   [flushExpiredOfflineDebounces].
     */
    fun applyPeerPresence(
        generation: Long,
        frameJson: JSONObject,
        source: String = SOURCE_CLOUD_5G,
    ): PresenceApplyResult {
        synchronized(stateLock) {
            val currentGen = connectionGeneration.get()
            if (generation != currentGen) {
                return PresenceApplyResult(
                    accepted = false,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                )
            }

            val peerId = optCleanString(frameJson, "peer_id")
            if (peerId.isEmpty() || !frameJson.has("online") || frameJson.isNull("online")) {
                return PresenceApplyResult(
                    accepted = true,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                    pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMsProvider()),
                )
            }

            val online = frameJson.optBoolean("online", false)
            val nowMs = nowMsProvider()
            val observedAtMs = frameJson.optLong("observed_at_ms", 0L).takeIf { it > 0L } ?: nowMs

            if (online) {
                pendingOfflineDeadlines.remove(peerId)

                val role = optCleanString(frameJson, "role")
                if (role == ROLE_CLOUD_PEER) {
                    return PresenceApplyResult(
                        accepted = true,
                        generation = currentGen,
                        authoritative = presenceAuthoritative,
                        pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
                    )
                }

                val existing = peersById[peerId]
                val hasExplicitRpcEntities = frameJson.has("rpc_entities") && !frameJson.isNull("rpc_entities")
                val events = ArrayList<String>()

                if (hasExplicitRpcEntities) {
                    val validRpc = extractValidRpcEntities(frameJson.optJSONArray("rpc_entities"))
                    if (validRpc.isEmpty()) {
                        // Peer explicitly has no RPC subscriptions (mobile device or bridge unsubscribed from RPC).
                        if (existing != null) {
                            val removedMachine = existing.machineId
                            peersById.remove(peerId)
                            tempFailureUntilMs.remove(peerId)
                            if (!isMachineOnlineLocked(removedMachine)) {
                                events.add(
                                    buildMachinePresenceEventJsonLocked(
                                        changedMachineId = removedMachine,
                                        changedOnline = false,
                                        observedAtMs = observedAtMs,
                                        source = source,
                                    )
                                )
                            }
                        }
                    } else {
                        val parsed = parsePeerObject(frameJson, observedAtMs, fallbackPeer = existing)
                        if (parsed != null) {
                            val prevMachine = existing?.machineId
                            val wasTargetOnline = isMachineOnlineLocked(parsed.machineId)
                            peersById[peerId] = parsed
                            tempFailureUntilMs.remove(peerId)

                            if (prevMachine != null && prevMachine != parsed.machineId && !isMachineOnlineLocked(prevMachine)) {
                                events.add(
                                    buildMachinePresenceEventJsonLocked(
                                        changedMachineId = prevMachine,
                                        changedOnline = false,
                                        observedAtMs = observedAtMs,
                                        source = source,
                                    )
                                )
                            }
                            if (!wasTargetOnline) {
                                events.add(
                                    buildMachinePresenceEventJsonLocked(
                                        changedMachineId = parsed.machineId,
                                        changedOnline = true,
                                        observedAtMs = observedAtMs,
                                        source = source,
                                    )
                                )
                            }
                        }
                    }
                } else if (existing != null) {
                    // Legacy servers or omit-empty serialization may omit rpc_entities on refresh for a known bridge.
                    val refreshedRole = role.ifEmpty { existing.role }
                    val candidateMachine = optCleanString(frameJson, "machine_id")
                        .takeIf { isValidMachineId(it) }
                        ?: existing.machineId
                    val refreshed = existing.copy(
                        machineId = candidateMachine,
                        role = refreshedRole,
                        lastSeenAtMs = observedAtMs,
                    )
                    val prevMachine = existing.machineId
                    val wasTargetOnline = isMachineOnlineLocked(candidateMachine)
                    peersById[peerId] = refreshed
                    tempFailureUntilMs.remove(peerId)

                    if (prevMachine != candidateMachine && !isMachineOnlineLocked(prevMachine)) {
                        events.add(
                            buildMachinePresenceEventJsonLocked(
                                changedMachineId = prevMachine,
                                changedOnline = false,
                                observedAtMs = observedAtMs,
                                source = source,
                            )
                        )
                    }
                    if (!wasTargetOnline) {
                        events.add(
                            buildMachinePresenceEventJsonLocked(
                                changedMachineId = candidateMachine,
                                changedOnline = true,
                                observedAtMs = observedAtMs,
                                source = source,
                            )
                        )
                    }
                }
                // Unknown peer without rpc_entities (e.g., mobile client whose empty list was omitted) is ignored.

                return PresenceApplyResult(
                    accepted = true,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                    events = events,
                    pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
                )
            } else {
                val existing = peersById[peerId]
                if (existing == null) {
                    return PresenceApplyResult(
                        accepted = true,
                        generation = currentGen,
                        authoritative = presenceAuthoritative,
                        pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
                    )
                }

                if (offlineDebounceMs <= 0L) {
                    pendingOfflineDeadlines.remove(peerId)
                    peersById.remove(peerId)
                    tempFailureUntilMs.remove(peerId)
                    val events = if (!isMachineOnlineLocked(existing.machineId)) {
                        listOf(
                            buildMachinePresenceEventJsonLocked(
                                changedMachineId = existing.machineId,
                                changedOnline = false,
                                observedAtMs = observedAtMs,
                                source = source,
                            )
                        )
                    } else {
                        emptyList()
                    }
                    return PresenceApplyResult(
                        accepted = true,
                        generation = currentGen,
                        authoritative = presenceAuthoritative,
                        events = events,
                        pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
                    )
                }

                pendingOfflineDeadlines[peerId] = nowMs + offlineDebounceMs
                return PresenceApplyResult(
                    accepted = true,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                    events = emptyList(),
                    pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
                )
            }
        }
    }

    /**
     * Commits all pending offline debounces whose deadline has elapsed for [generation].
     * Emits `machine_presence(online=false)` only when no remaining online peer serves that `machine_id`.
     */
    fun flushExpiredOfflineDebounces(
        generation: Long,
        source: String = SOURCE_CLOUD_5G,
    ): PresenceApplyResult {
        synchronized(stateLock) {
            val currentGen = connectionGeneration.get()
            if (generation != currentGen) {
                return PresenceApplyResult(
                    accepted = false,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                )
            }

            val nowMs = nowMsProvider()
            val expiredIds = ArrayList<String>()
            for ((peerId, deadline) in pendingOfflineDeadlines) {
                if (deadline <= nowMs) {
                    expiredIds.add(peerId)
                }
            }

            if (expiredIds.isEmpty()) {
                return PresenceApplyResult(
                    accepted = true,
                    generation = currentGen,
                    authoritative = presenceAuthoritative,
                    events = emptyList(),
                    pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
                )
            }

            val affectedMachines = LinkedHashSet<String>()
            for (peerId in expiredIds) {
                pendingOfflineDeadlines.remove(peerId)
                tempFailureUntilMs.remove(peerId)
                val removed = peersById.remove(peerId)
                if (removed != null) {
                    affectedMachines.add(removed.machineId)
                }
            }

            val events = ArrayList<String>()
            for (machineId in affectedMachines.sorted()) {
                if (!isMachineOnlineLocked(machineId)) {
                    events.add(
                        buildMachinePresenceEventJsonLocked(
                            changedMachineId = machineId,
                            changedOnline = false,
                            observedAtMs = nowMs,
                            source = source,
                        )
                    )
                }
            }

            return PresenceApplyResult(
                accepted = true,
                generation = currentGen,
                authoritative = presenceAuthoritative,
                events = events,
                pendingOfflineDelayMs = nextPendingDebounceDelayLocked(nowMs),
            )
        }
    }

    /**
     * Temporarily demotes [peerId] for [cooldownMs] (default 15s) after a transient failure.
     * When all candidate peers are demoted, routing still falls back to them to avoid starvation.
     */
    fun recordTemporaryFailure(
        peerId: String,
        cooldownMs: Long = tempFailureCooldownMs,
    ) {
        val cleanId = peerId.trim()
        if (cleanId.isEmpty() || cooldownMs <= 0L) return
        synchronized(stateLock) {
            tempFailureUntilMs[cleanId] = nowMsProvider() + cooldownMs
        }
    }

    /**
     * Clears any temporary failure cooldown for [peerId].
     */
    fun clearTemporaryFailure(peerId: String) {
        val cleanId = peerId.trim()
        if (cleanId.isEmpty()) return
        synchronized(stateLock) {
            tempFailureUntilMs.remove(cleanId)
        }
    }

    fun isInTemporaryFailureCooldown(peerId: String): Boolean {
        val cleanId = peerId.trim()
        if (cleanId.isEmpty()) return false
        synchronized(stateLock) {
            pruneExpiredCooldownsLocked(nowMsProvider())
            return tempFailureUntilMs.containsKey(cleanId)
        }
    }

    fun onlineMachines(): List<String> = synchronized(stateLock) {
        snapshotOnlineMachinesLocked()
    }

    fun onlinePeers(): List<OnlineBridgePeer> = synchronized(stateLock) {
        snapshotOnlinePeersLocked()
    }

    fun findOnlinePeersForMachine(machineId: String): List<OnlineBridgePeer> {
        val clean = machineId.trim()
        if (!isValidMachineId(clean)) return emptyList()
        synchronized(stateLock) {
            return snapshotOnlinePeersLocked().filter { it.machineId == clean }
        }
    }

    /**
     * Resolves the target online bridge peer and exact RPC entity for an HTTP-over-5G request.
     */
    fun resolveRoute(
        method: String,
        path: String,
        query: Map<String, String> = emptyMap(),
        bodyJson: String? = null,
        pinnedMachineHeader: String? = null,
    ): BridgeRouteDecision {
        // 1. Validate explicit X-CatLink-Target-Machine header first; never synthesize raw entity names.
        val rawPinned = pinnedMachineHeader?.trim().orEmpty()
        if (rawPinned.isNotEmpty()) {
            if (!isValidMachineId(rawPinned)) {
                return BridgeRouteDecision.InvalidTarget(rawPinned)
            }
            return resolveForTargetSpec(TargetSpec.StrictMachine(rawPinned))
        }

        val upperMethod = method.trim().uppercase(Locale.ROOT)
        val normalizedPath = normalizePath(path)
        val effectiveQuery = mergePathQuery(path, query)
        val bodyObj = parseBodyObject(bodyJson)

        val spec = classifyRoute(
            upperMethod = upperMethod,
            normalizedPath = normalizedPath,
            query = effectiveQuery,
            bodyObj = bodyObj,
        )
        return resolveForTargetSpec(spec)
    }

    /**
     * Selects the exact RPC entity belonging to [peer], keeping traffic pinned to a single bridge instance.
     */
    fun rpcEntityForPeer(
        peer: OnlineBridgePeer,
        preferredMachine: String? = null,
    ): String {
        val targetMachine = preferredMachine?.trim().orEmpty()
        if (targetMachine.isNotEmpty()) {
            val scopedPreferred = "$RPC_ENTITY_PREFIX$targetMachine"
            if (peer.rpcEntities.contains(scopedPreferred)) {
                return scopedPreferred
            }
            if (peer.isPrimary && peer.rpcEntities.contains(LEGACY_RPC_ENTITY)) {
                return LEGACY_RPC_ENTITY
            }
        }
        val peerScoped = "$RPC_ENTITY_PREFIX${peer.machineId}"
        if (peer.rpcEntities.contains(peerScoped)) {
            return peerScoped
        }
        if (peer.rpcEntities.contains(LEGACY_RPC_ENTITY)) {
            return LEGACY_RPC_ENTITY
        }
        return peer.rpcEntities.sorted().firstOrNull() ?: LEGACY_RPC_ENTITY
    }

    /**
     * Maps a [BridgeRouteDecision] to its corresponding HTTP status code for local proxy responses.
     */
    fun httpStatusForDecision(decision: BridgeRouteDecision): Int = when (decision) {
        is BridgeRouteDecision.InvalidTarget -> 400
        is BridgeRouteDecision.OfflineTarget -> 503
        is BridgeRouteDecision.NoOnlineBridge -> 503
        is BridgeRouteDecision.RouteTo -> 200
        is BridgeRouteDecision.FallbackLegacy -> 200
    }

    /**
     * Builds the canonical structured error envelope for offline or invalid-target routing decisions.
     */
    fun buildOfflineEnvelopeJson(decision: BridgeRouteDecision): String {
        val root = JSONObject().put("ok", false)
        val data = JSONObject()
        when (decision) {
            is BridgeRouteDecision.OfflineTarget -> {
                root.put("error_code", ERR_TARGET_MACHINE_OFFLINE)
                root.put("error_message", "目标电脑 ${decision.targetMachine} 当前离线")
                data.put("target_machine", decision.targetMachine)
                data.put("online_machines", stringListToJsonArray(decision.onlineMachines))
                data.put("online_peers", peersToJsonArray(decision.onlinePeers))
            }

            is BridgeRouteDecision.NoOnlineBridge -> {
                root.put("error_code", ERR_NO_ONLINE_BRIDGE)
                root.put("error_message", "当前没有在线电脑可处理请求")
                data.put("online_machines", stringListToJsonArray(decision.onlineMachines))
                data.put("online_peers", peersToJsonArray(decision.onlinePeers))
            }

            is BridgeRouteDecision.InvalidTarget -> {
                val snapMachines: List<String>
                val snapPeers: List<OnlineBridgePeer>
                synchronized(stateLock) {
                    snapMachines = snapshotOnlineMachinesLocked()
                    snapPeers = snapshotOnlinePeersLocked()
                }
                val safeTarget = sanitizeErrorSnippet(decision.rawTarget)
                root.put("error_code", ERR_INVALID_TARGET_MACHINE)
                root.put("error_message", "非法的目标机器标识")
                data.put("target_machine", safeTarget)
                data.put("online_machines", stringListToJsonArray(snapMachines))
                data.put("online_peers", peersToJsonArray(snapPeers))
            }

            is BridgeRouteDecision.RouteTo,
            is BridgeRouteDecision.FallbackLegacy -> {
                val snapMachines: List<String>
                val snapPeers: List<OnlineBridgePeer>
                synchronized(stateLock) {
                    snapMachines = snapshotOnlineMachinesLocked()
                    snapPeers = snapshotOnlinePeersLocked()
                }
                root.put("error_code", ERR_NO_ONLINE_BRIDGE)
                root.put("error_message", "当前请求未命中离线错误状态")
                data.put("online_machines", stringListToJsonArray(snapMachines))
                data.put("online_peers", peersToJsonArray(snapPeers))
            }
        }
        root.put("data", data)
        return root.toString()
    }

    /**
     * Builds a `machine_presence` real-time event JSON string for WebView / UI subscribers.
     */
    fun buildMachinePresenceEventJson(
        changedMachineId: String,
        changedOnline: Boolean,
        source: String = SOURCE_CLOUD_5G,
        observedAtMs: Long = nowMsProvider(),
    ): String {
        synchronized(stateLock) {
            return buildMachinePresenceEventJsonLocked(
                changedMachineId = changedMachineId,
                changedOnline = changedOnline,
                observedAtMs = observedAtMs,
                source = source,
            )
        }
    }

    /**
     * Builds an authoritative online machines snapshot JSON string for foreground replay / JS bridge queries.
     */
    fun buildOnlineSnapshotJson(source: String = SOURCE_CLOUD_5G): String {
        synchronized(stateLock) {
            val machines = snapshotOnlineMachinesLocked()
            val peers = snapshotOnlinePeersLocked()
            return JSONObject()
                .put("authoritative", presenceAuthoritative)
                .put("generation", connectionGeneration.get())
                .put("source", source.trim().ifEmpty { SOURCE_CLOUD_5G })
                .put("observed_at_ms", nowMsProvider())
                .put("online_machines", stringListToJsonArray(machines))
                .put("online_peers", peersToJsonArray(peers))
                .toString()
        }
    }

    // ---- Internal routing classification ----

    private sealed class TargetSpec {
        data class StrictMachine(val machineId: String) : TargetSpec()
        data class FailoverAny(val preferredMachine: String? = null) : TargetSpec()
        data class Invalid(val rawTarget: String) : TargetSpec()
    }

    private fun classifyRoute(
        upperMethod: String,
        normalizedPath: String,
        query: Map<String, String>,
        bodyObj: JSONObject?,
    ): TargetSpec {
        // A. POST /api/v1/messages: conv:<M>:* or board:<M>:* are strictly pinned; owner:transfer / owner:inbox failover.
        if (upperMethod == "POST" && normalizedPath == "/api/v1/messages") {
            val targetEntity = optCleanString(bodyObj, "target_entity")
            val match = CONV_OR_BOARD_TARGET_REGEX.matchEntire(targetEntity)
            if (match != null) {
                val candidate = match.groupValues[1].trim()
                return if (isValidMachineId(candidate)) {
                    TargetSpec.StrictMachine(candidate)
                } else {
                    TargetSpec.Invalid(candidate)
                }
            }
            return TargetSpec.FailoverAny()
        }

        // B. Boards endpoints:
        //    - POST /api/v1/boards/:machine/:boardId/{posts,invite,subscribe} -> strictly pinned to :machine
        //    - GET  /api/v1/boards/:machine/:boardId/{posts,members} -> prefer :machine, failover to any online bridge
        val boardMatch = BOARD_PATH_REGEX.matchEntire(normalizedPath)
        if (boardMatch != null) {
            val rawMachine = percentDecodeSegment(boardMatch.groupValues[1]).trim()
            val action = boardMatch.groupValues[3]
            if (!isValidMachineId(rawMachine)) {
                return TargetSpec.Invalid(rawMachine)
            }
            if (upperMethod == "POST" && (action == "posts" || action == "invite" || action == "subscribe")) {
                return TargetSpec.StrictMachine(rawMachine)
            }
            if (upperMethod == "GET" && (action == "posts" || action == "members")) {
                return TargetSpec.FailoverAny(preferredMachine = rawMachine)
            }
        }

        // C. POST /api/v1/boards with explicit body.machine_id -> strictly pinned to that machine.
        if (upperMethod == "POST" && normalizedPath == "/api/v1/boards") {
            val rawMachine = optCleanString(bodyObj, "machine_id")
            if (rawMachine.isNotEmpty()) {
                return if (isValidMachineId(rawMachine)) {
                    TargetSpec.StrictMachine(rawMachine)
                } else {
                    TargetSpec.Invalid(rawMachine)
                }
            }
            return TargetSpec.FailoverAny()
        }

        // D. Conversation control actions: POST /api/v1/conversations/:entityId/{stop,prompt-response}
        val convCtrlMatch = CONV_CONTROL_PATH_REGEX.matchEntire(normalizedPath)
        if (upperMethod == "POST" && convCtrlMatch != null) {
            val decodedEntity = percentDecodeSegment(convCtrlMatch.groupValues[1]).trim()
            val convMatch = CONV_ENTITY_REGEX.matchEntire(decodedEntity)
            if (convMatch != null) {
                val candidate = convMatch.groupValues[1].trim()
                return if (isValidMachineId(candidate)) {
                    TargetSpec.StrictMachine(candidate)
                } else {
                    TargetSpec.Invalid(candidate)
                }
            }
            return TargetSpec.FailoverAny()
        }

        // E. Explicit machine-agnostic read-only remote device listing / wallpaper endpoints.
        if (upperMethod == "GET" && (
                normalizedPath == "/api/v1/remote/devices" ||
                    normalizedPath.startsWith("/api/v1/remote/devices/")
                )
        ) {
            return TargetSpec.FailoverAny()
        }

        // F. Remote control / terminal / SSH / ADB endpoints targeting dev_<M> or machine_id=<M>.
        if (isMachineScopedOpsPath(normalizedPath)) {
            extractMachineTargetFromPayload(query, bodyObj)?.let { return it }
            return TargetSpec.FailoverAny()
        }

        // G. All other machine-agnostic endpoints (status, directory, contacts, bootstrap, profile,
        //    stickers, messages history/search, transfer, read/mute, sync, commands, diagnostics,
        //    storage, bundles, export-bundle, upload without pinned header) fail over to any live bridge.
        return TargetSpec.FailoverAny()
    }

    private fun isMachineScopedOpsPath(normalizedPath: String): Boolean {
        return normalizedPath.startsWith("/api/v1/remote/") ||
            normalizedPath.startsWith("/api/v1/terminal/") ||
            normalizedPath.startsWith("/api/v1/ssh/") ||
            normalizedPath.startsWith("/api/v1/adb/")
    }

    private fun extractMachineTargetFromPayload(
        query: Map<String, String>,
        bodyObj: JSONObject?,
    ): TargetSpec? {
        val rawMachineFromBody = optCleanString(bodyObj, "machine_id")
        if (rawMachineFromBody.isNotEmpty()) {
            return if (isValidMachineId(rawMachineFromBody)) {
                TargetSpec.StrictMachine(rawMachineFromBody)
            } else {
                TargetSpec.Invalid(rawMachineFromBody)
            }
        }
        val rawMachineFromQuery = query["machine_id"]?.trim().orEmpty()
        if (rawMachineFromQuery.isNotEmpty()) {
            return if (isValidMachineId(rawMachineFromQuery)) {
                TargetSpec.StrictMachine(rawMachineFromQuery)
            } else {
                TargetSpec.Invalid(rawMachineFromQuery)
            }
        }

        val deviceCandidates = listOf(
            optCleanString(bodyObj, "device_id"),
            optCleanString(bodyObj, "target_device_id"),
            query["device_id"]?.trim().orEmpty(),
            query["target_device_id"]?.trim().orEmpty(),
        )
        for (rawDev in deviceCandidates) {
            if (rawDev.isEmpty()) continue
            if (rawDev.startsWith("dev_")) {
                val candidate = rawDev.substring(4).trim()
                return if (isValidMachineId(candidate)) {
                    TargetSpec.StrictMachine(candidate)
                } else {
                    TargetSpec.Invalid(candidate.ifEmpty { rawDev })
                }
            }
        }
        return null
    }

    private fun resolveForTargetSpec(spec: TargetSpec): BridgeRouteDecision {
        if (spec is TargetSpec.Invalid) {
            return BridgeRouteDecision.InvalidTarget(spec.rawTarget)
        }

        synchronized(stateLock) {
            val nowMs = nowMsProvider()
            pruneExpiredCooldownsLocked(nowMs)

            // Legacy cloud relay compatibility: non-authoritative and no observed online peers.
            if (!presenceAuthoritative && peersById.isEmpty()) {
                return BridgeRouteDecision.FallbackLegacy(LEGACY_RPC_ENTITY)
            }

            val allPeers = snapshotOnlinePeersLocked()
            val allMachines = snapshotOnlineMachinesLocked()

            return when (spec) {
                is TargetSpec.StrictMachine -> {
                    val candidates = allPeers.filter { it.machineId == spec.machineId }
                    if (candidates.isEmpty()) {
                        BridgeRouteDecision.OfflineTarget(
                            targetMachine = spec.machineId,
                            onlineMachines = allMachines,
                            onlinePeers = allPeers,
                        )
                    } else {
                        val ordered = sortPeersForMachineLocked(candidates, spec.machineId)
                        val selected = ordered.first()
                        val targetEntity = rpcEntityForPeer(selected, preferredMachine = spec.machineId)
                        BridgeRouteDecision.RouteTo(
                            peer = selected,
                            targetRpcEntity = targetEntity,
                            fallbackPeers = ordered.drop(1),
                        )
                    }
                }

                is TargetSpec.FailoverAny -> {
                    if (allPeers.isEmpty()) {
                        BridgeRouteDecision.NoOnlineBridge(
                            onlineMachines = allMachines,
                            onlinePeers = allPeers,
                        )
                    } else {
                        val ordered = sortPeersForFailoverLocked(allPeers, spec.preferredMachine)
                        val selected = ordered.first()
                        val targetEntity = rpcEntityForPeer(selected, preferredMachine = null)
                        BridgeRouteDecision.RouteTo(
                            peer = selected,
                            targetRpcEntity = targetEntity,
                            fallbackPeers = ordered.drop(1),
                        )
                    }
                }

                is TargetSpec.Invalid -> BridgeRouteDecision.InvalidTarget(spec.rawTarget)
            }
        }
    }

    // ---- Internal state & formatting helpers (must hold stateLock) ----

    private fun sortPeersForMachineLocked(
        peers: List<OnlineBridgePeer>,
        targetMachine: String,
    ): List<OnlineBridgePeer> {
        val exactScoped = "$RPC_ENTITY_PREFIX$targetMachine"
        return peers.sortedWith(
            compareBy<OnlineBridgePeer>(
                { tempFailureUntilMs.containsKey(it.peerId) },
                { !it.rpcEntities.contains(exactScoped) },
                { !it.isPrimary },
                { -it.lastSeenAtMs },
                { it.peerId },
            )
        )
    }

    private fun sortPeersForFailoverLocked(
        peers: List<OnlineBridgePeer>,
        preferredMachine: String?,
    ): List<OnlineBridgePeer> {
        return peers.sortedWith(
            compareBy<OnlineBridgePeer>(
                { tempFailureUntilMs.containsKey(it.peerId) },
                { preferredMachine == null || it.machineId != preferredMachine },
                { !it.isPrimary },
                { it.machineId },
                { it.peerId },
            )
        )
    }

    private fun pruneExpiredCooldownsLocked(nowMs: Long) {
        if (tempFailureUntilMs.isEmpty()) return
        val iter = tempFailureUntilMs.entries.iterator()
        while (iter.hasNext()) {
            val entry = iter.next()
            if (entry.value <= nowMs) {
                iter.remove()
            }
        }
    }

    private fun isMachineOnlineLocked(machineId: String): Boolean {
        for (peer in peersById.values) {
            if (peer.machineId == machineId) return true
        }
        return false
    }

    private fun snapshotOnlineMachinesLocked(): List<String> {
        val set = LinkedHashSet<String>()
        for (peer in peersById.values) {
            set.add(peer.machineId)
        }
        return set.sorted()
    }

    private fun snapshotOnlinePeersLocked(): List<OnlineBridgePeer> {
        return peersById.values.sortedWith(
            compareBy<OnlineBridgePeer>({ it.machineId }, { it.peerId })
        )
    }

    private fun nextPendingDebounceDelayLocked(nowMs: Long): Long? {
        if (pendingOfflineDeadlines.isEmpty()) return null
        var minDeadline = Long.MAX_VALUE
        for (deadline in pendingOfflineDeadlines.values) {
            if (deadline < minDeadline) {
                minDeadline = deadline
            }
        }
        return (minDeadline - nowMs).coerceAtLeast(1L)
    }

    private fun buildMachineDiffEventsLocked(
        prevMachines: Set<String>,
        nextMachines: Set<String>,
        observedAtMs: Long,
        source: String,
    ): List<String> {
        val changes = ArrayList<Pair<String, Boolean>>()
        for (m in nextMachines) {
            if (!prevMachines.contains(m)) {
                changes.add(m to true)
            }
        }
        for (m in prevMachines) {
            if (!nextMachines.contains(m)) {
                changes.add(m to false)
            }
        }
        changes.sortBy { it.first }
        return changes.map { (machineId, online) ->
            buildMachinePresenceEventJsonLocked(
                changedMachineId = machineId,
                changedOnline = online,
                observedAtMs = observedAtMs,
                source = source,
            )
        }
    }

    private fun buildMachinePresenceEventJsonLocked(
        changedMachineId: String,
        changedOnline: Boolean,
        observedAtMs: Long,
        source: String,
    ): String {
        val machines = snapshotOnlineMachinesLocked()
        val peers = snapshotOnlinePeersLocked()
        val data = JSONObject()
            .put("machine_id", changedMachineId)
            .put("online", changedOnline)
            .put("online_machines", stringListToJsonArray(machines))
            .put("online_peers", peersToJsonArray(peers))
            .put("observed_at_ms", observedAtMs)
            .put("authoritative", presenceAuthoritative)
            .put("source", source.trim().ifEmpty { SOURCE_CLOUD_5G })
        return JSONObject()
            .put("type", "machine_presence")
            .put("data", data)
            .toString()
    }

    private fun parsePeerObject(
        obj: JSONObject,
        observedAtMs: Long,
        fallbackPeer: OnlineBridgePeer?,
    ): OnlineBridgePeer? {
        val peerId = optCleanString(obj, "peer_id")
        if (peerId.isEmpty()) return null

        val role = optCleanString(obj, "role").ifEmpty { fallbackPeer?.role.orEmpty() }
        if (role == ROLE_CLOUD_PEER) return null

        val validRpcEntities = extractValidRpcEntities(obj.optJSONArray("rpc_entities"))
        if (validRpcEntities.isEmpty()) return null

        var machineId = optCleanString(obj, "machine_id")
        if (machineId.isEmpty()) {
            machineId = inferMachineIdFromRpcEntities(validRpcEntities)
                ?: fallbackPeer?.machineId.orEmpty()
        }
        if (!isValidMachineId(machineId)) return null

        val isPrimary = validRpcEntities.contains(LEGACY_RPC_ENTITY) ||
            obj.optBoolean("is_primary", false) ||
            obj.optBoolean("rpc_primary", false)

        return OnlineBridgePeer(
            peerId = peerId,
            machineId = machineId,
            role = role,
            rpcEntities = validRpcEntities,
            isPrimary = isPrimary,
            lastSeenAtMs = observedAtMs,
        )
    }

    companion object {
        const val OFFLINE_DEBOUNCE_MS = 1_500L
        const val DEFAULT_TEMP_FAILURE_COOLDOWN_MS = 15_000L
        const val LEGACY_RPC_ENTITY = "L_catlink_rpc"
        const val RPC_ENTITY_PREFIX = "L_catlink_rpc:"
        const val CAP_PRESENCE_ONLINE_PEERS_V1 = "presence_online_peers_v1"
        const val SOURCE_CLOUD_5G = "cloud_5g"
        const val ROLE_CLOUD_PEER = "cloud_peer"

        const val ERR_TARGET_MACHINE_OFFLINE = "TARGET_MACHINE_OFFLINE"
        const val ERR_NO_ONLINE_BRIDGE = "NO_ONLINE_BRIDGE"
        const val ERR_INVALID_TARGET_MACHINE = "INVALID_TARGET_MACHINE"

        private val MACHINE_ID_REGEX = Regex("^[a-zA-Z0-9._-]{1,64}$")
        private val SCOPED_RPC_ENTITY_REGEX = Regex("^L_catlink_rpc:([a-zA-Z0-9._-]{1,64})$")
        private val CONV_OR_BOARD_TARGET_REGEX = Regex("^(?:conv|board):([^:]+):.*$")
        private val CONV_ENTITY_REGEX = Regex("^conv:([^:]+):.*$")
        private val BOARD_PATH_REGEX = Regex("^/api/v1/boards/([^/]+)/([^/]+)/(posts|invite|subscribe|members)$")
        private val CONV_CONTROL_PATH_REGEX = Regex("^/api/v1/conversations/([^/]+)/(stop|prompt-response)$")

        fun isValidMachineId(raw: String?): Boolean {
            if (raw.isNullOrEmpty()) return false
            if (raw == "." || raw == "..") return false
            return MACHINE_ID_REGEX.matches(raw)
        }

        fun isValidRpcEntity(raw: String?): Boolean {
            if (raw.isNullOrEmpty()) return false
            val trimmed = raw.trim()
            if (trimmed == LEGACY_RPC_ENTITY) return true
            val match = SCOPED_RPC_ENTITY_REGEX.matchEntire(trimmed) ?: return false
            return isValidMachineId(match.groupValues[1])
        }

        fun extractCapabilities(serverHelloJson: JSONObject?): Set<String> {
            if (serverHelloJson == null) return emptySet()
            val arr = serverHelloJson.optJSONArray("capabilities") ?: return emptySet()
            val out = LinkedHashSet<String>()
            for (i in 0 until arr.length()) {
                if (arr.isNull(i)) continue
                val cap = arr.optString(i, "").trim()
                if (cap.isNotEmpty()) out.add(cap)
            }
            return out
        }

        fun extractValidRpcEntities(arr: JSONArray?): Set<String> {
            if (arr == null || arr.length() == 0) return emptySet()
            val out = LinkedHashSet<String>()
            for (i in 0 until arr.length()) {
                if (arr.isNull(i)) continue
                val raw = arr.optString(i, "").trim()
                if (isValidRpcEntity(raw)) {
                    out.add(raw)
                }
            }
            return out.sorted().toCollection(LinkedHashSet())
        }

        fun inferMachineIdFromRpcEntities(rpcEntities: Collection<String>): String? {
            for (ent in rpcEntities.sorted()) {
                val match = SCOPED_RPC_ENTITY_REGEX.matchEntire(ent) ?: continue
                val candidate = match.groupValues[1]
                if (isValidMachineId(candidate)) {
                    return candidate
                }
            }
            return null
        }

        private fun normalizePath(rawPath: String): String {
            val withoutQuery = rawPath.trim().substringBefore('?').substringBefore('#')
            if (withoutQuery.isEmpty()) return "/"
            val trimmed = if (withoutQuery.length > 1) withoutQuery.trimEnd('/') else withoutQuery
            return if (trimmed.isEmpty()) "/" else trimmed
        }

        private fun mergePathQuery(
            rawPath: String,
            explicitQuery: Map<String, String>,
        ): Map<String, String> {
            val qIndex = rawPath.indexOf('?')
            if (qIndex < 0) return explicitQuery
            val queryPart = rawPath.substring(qIndex + 1).substringBefore('#')
            if (queryPart.isEmpty()) return explicitQuery
            val merged = LinkedHashMap<String, String>()
            for (pair in queryPart.split('&')) {
                if (pair.isEmpty()) continue
                val eq = pair.indexOf('=')
                val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
                val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
                val key = percentDecodeSegment(rawKey.replace('+', ' ')).trim()
                if (key.isEmpty()) continue
                val value = percentDecodeSegment(rawVal.replace('+', ' ')).trim()
                merged[key] = value
            }
            for ((k, v) in explicitQuery) {
                merged[k] = v
            }
            return merged
        }

        private fun parseBodyObject(bodyJson: String?): JSONObject? {
            if (bodyJson.isNullOrBlank()) return null
            val trimmed = bodyJson.trim()
            if (!trimmed.startsWith("{")) return null
            return try {
                JSONObject(trimmed)
            } catch (_: Throwable) {
                null
            }
        }

        private fun optCleanString(obj: JSONObject?, key: String): String {
            if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
            return obj.optString(key, "").trim()
        }

        private fun sanitizeErrorSnippet(raw: String): String {
            val cleaned = raw
                .replace('\r', ' ')
                .replace('\n', ' ')
                .replace('\u0000', ' ')
                .trim()
            return if (cleaned.length > 80) cleaned.substring(0, 80) else cleaned
        }

        private fun stringListToJsonArray(items: List<String>): JSONArray {
            val arr = JSONArray()
            for (item in items) {
                arr.put(item)
            }
            return arr
        }

        private fun peersToJsonArray(peers: List<OnlineBridgePeer>): JSONArray {
            val arr = JSONArray()
            for (peer in peers) {
                val rpcArr = JSONArray()
                for (ent in peer.rpcEntities.sorted()) {
                    rpcArr.put(ent)
                }
                arr.put(
                    JSONObject()
                        .put("peer_id", peer.peerId)
                        .put("machine_id", peer.machineId)
                        .put("role", peer.role)
                        .put("rpc_entities", rpcArr)
                        .put("is_primary", peer.isPrimary)
                        .put("last_seen_at_ms", peer.lastSeenAtMs)
                )
            }
            return arr
        }

        /**
         * RFC 3986 percent-decoding for URL path segments (preserves literal `+` unlike form URLDecoder).
         */
        private fun percentDecodeSegment(raw: String): String {
            if (!raw.contains('%')) return raw
            val out = ByteArrayOutputStream(raw.length)
            var i = 0
            while (i < raw.length) {
                val ch = raw[i]
                if (ch == '%' && i + 2 < raw.length) {
                    val hi = Character.digit(raw[i + 1], 16)
                    val lo = Character.digit(raw[i + 2], 16)
                    if (hi >= 0 && lo >= 0) {
                        out.write((hi shl 4) or lo)
                        i += 3
                        continue
                    }
                }
                val encoded = ch.toString().toByteArray(Charsets.UTF_8)
                out.write(encoded, 0, encoded.size)
                i++
            }
            return String(out.toByteArray(), Charsets.UTF_8)
        }
    }
}
