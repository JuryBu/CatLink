package io.github.jurybu.catlink

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.Closeable
import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

data class RpcHttpResponse(
    val status: Int,
    val bodyJson: String,
    val handledByMachine: String? = null,
    val handledByPeerId: String? = null,
)

data class DownloadedFileResult(
    val status: Int,
    val contentType: String,
    val fileName: String,
    val contentLength: Long,
    val inlineBytes: ByteArray? = null,
    val tempFile: File? = null,
    val errorBodyJson: String? = null,
    val variant: String = "",
    val handledByMachine: String? = null,
) : Closeable {
    override fun close() {
        val f = tempFile ?: return
        try {
            if (f.exists()) f.delete()
        } catch (_: Exception) {
        }
    }
}

/**
 * Lightweight in-process progress bus bridging [CloudRelay5gTransport] 5G bundle downloads
 * (which stream 0x24 frames before [LocalHttpProxyBridge] flushes the HTTP response) directly to
 * [io.github.jurybu.catlink.files.CatLinkAttachmentManager] so users see smooth real-time
 * percentages (e.g. 3% -> 30% -> 48% -> 95% -> 100%) instead of stalling at 1%.
 */
object NativeDownloadProgressBus {
    private val listeners = ConcurrentHashMap<String, (downloadedBytes: Long, totalBytes: Long, stage: String) -> Unit>()
    private val cancelledIds = ConcurrentHashMap.newKeySet<String>()

    fun register(
        downloadId: String,
        listener: (downloadedBytes: Long, totalBytes: Long, stage: String) -> Unit,
    ) {
        if (downloadId.isBlank()) return
        cancelledIds.remove(downloadId)
        listeners[downloadId] = listener
    }

    fun unregister(downloadId: String?) {
        if (downloadId.isNullOrBlank()) return
        listeners.remove(downloadId)
    }

    fun markCancelled(downloadId: String?) {
        if (downloadId.isNullOrBlank()) return
        if (cancelledIds.size > 256) {
            cancelledIds.clear()
        }
        cancelledIds.add(downloadId)
    }

    fun isCancelled(downloadId: String?): Boolean {
        if (downloadId.isNullOrBlank()) return false
        return cancelledIds.contains(downloadId)
    }

    fun clearCancelled(downloadId: String?) {
        if (downloadId.isNullOrBlank()) return
        cancelledIds.remove(downloadId)
    }

    fun report(downloadId: String?, downloadedBytes: Long, totalBytes: Long, stage: String) {
        if (downloadId.isNullOrBlank()) return
        val cb = listeners[downloadId] ?: return
        try {
            cb(downloadedBytes, totalBytes, stage)
        } catch (_: Throwable) {
        }
    }
}

/**
 * Native 5G / off-LAN cloud-array TCP 443 encrypted transport (CRLY\x01 + ChaCha20-Poly1305 + catlink_rpc + 0x20..0x25 bundles).
 * Shares one low-power TLS connection for RPC requests, real-time P_owner push notifications,
 * and streaming CBIN-V1 binary attachment upload/download up to 64 MiB.
 */
class CloudRelay5gTransport(
    endpoints: List<RelayEndpoint>,
    private val clusterSecret: String,
    private val authToken: String,
    private val ownerEntity: String = "P_owner",
    private val rpcEntity: String = "L_catlink_rpc",
    private val peerId: String = "P_owner_android",
    private val machineId: String = "android",
    private val onRealtimeEvent: (String) -> Unit,
    private val onConnectionState: (Boolean, String) -> Unit,
    private val initialGatewayPeerId: String = DEFAULT_GATEWAY_PEER_ID,
    private val tenantAuthProvider: (() -> io.github.jurybu.catlink.social.TenantV3TransportAuth?)? = null,
    private val onClusterManifestReceived: ((JSONObject) -> Unit)? = null,
    private val onDomainTopologyReceived: ((JSONObject) -> Unit)? = null,
    private val onPublicTopologyReceived: ((JSONObject) -> Unit)? = null,
) {
    private sealed class DownloadChunkEvent {
        class Chunk(val header: JSONObject, val data: ByteArray) : DownloadChunkEvent()
        class Failure(val error: Throwable) : DownloadChunkEvent()
    }

    private class BundleDownloadSession(
        val reqId: String,
        val bundleId: String,
    ) {
        val queue = LinkedBlockingQueue<DownloadChunkEvent>(64)
        private val closed = AtomicBoolean(false)

        fun enqueueChunk(header: JSONObject, data: ByteArray) {
            val ev = DownloadChunkEvent.Chunk(header, data)
            val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(DOWNLOAD_QUEUE_ENQUEUE_TIMEOUT_MS)
            while (!closed.get()) {
                val remainNs = deadlineNs - System.nanoTime()
                if (remainNs <= 0L) {
                    fail(
                        TimeoutException(
                            "下载分片队列背压超时 (${DOWNLOAD_QUEUE_ENQUEUE_TIMEOUT_MS}ms)，已中止单次下载以保护 5G 通道"
                        )
                    )
                    return
                }
                try {
                    val waitNs = minOf(remainNs, TimeUnit.MILLISECONDS.toNanos(200L))
                    if (queue.offer(ev, waitNs, TimeUnit.NANOSECONDS)) return
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    fail(InterruptedException("5G 读循环被中断"))
                    return
                }
            }
        }

        fun fail(err: Throwable) {
            if (!closed.compareAndSet(false, true)) return
            queue.clear()
            queue.offer(DownloadChunkEvent.Failure(err))
        }

        fun close() {
            closed.set(true)
            queue.clear()
        }
    }

    internal data class DevicePrivacySnapshot(
        val privacyActive: Boolean,
        val privacyMode: String,
        val privacyWarning: String?,
        val updatedAtMs: Long,
    )

    private val running = AtomicBoolean(false)
    private val connected = AtomicBoolean(false)
    private val reconnectRequested = AtomicBoolean(false)
    private val ioThreadRef = AtomicReference<Thread?>(null)
    private val writeLock = Any()
    private val pendingRpcs = ConcurrentHashMap<String, CompletableFuture<RpcHttpResponse>>()
    private val pendingBundleOps = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
    private val pendingBundleOpsByBundleId = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
    private val pendingDownloads = ConcurrentHashMap<String, BundleDownloadSession>()
    private val activeUploadChunkAborts = ConcurrentHashMap<String, AtomicReference<Throwable?>>()
    private val endpointNodeIds = ConcurrentHashMap<String, String>()
    private val devicePrivacySnapshots = ConcurrentHashMap<String, DevicePrivacySnapshot>()
    private val bundleTransferSemaphore = Semaphore(MAX_CONCURRENT_BUNDLE_TRANSFERS, true)
    private val pingSeq = AtomicLong(0)
    private val lastPongAtMs = AtomicLong(0L)
    private val lastPingSentAtMs = AtomicLong(0L)
    private val statusProbeInFlight = AtomicBoolean(false)
    private val random = SecureRandom()
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val pingExecutor = Executors.newSingleThreadScheduledExecutor()
    private val pingScheduleLock = Any()
    private val scheduledPingFuture = AtomicReference<ScheduledFuture<*>?>(null)
    private val bridgeRouter = RelayBridgeRouter()
    @Volatile
    private var activeConnectionGen: Long = 0L
    private val offlineDebounceLock = Any()
    private val offlineDebounceFuture = AtomicReference<ScheduledFuture<*>?>(null)
    private val healthTracker = CloudNodeHealthTracker()
    private val emptyCloudProbeLock = Any()
    private val emptyCloudProbeFuture = AtomicReference<ScheduledFuture<*>?>(null)
    @Volatile
    private var pendingForcedStatusMessage: String? = null
    private val cursorLock = Any()
    @Volatile
    private var activeEndpoints: List<RelayEndpoint> = endpoints.toList()
    private var endpointCursor = 0
    @Volatile
    private var pendingReconnectJitterMs: Long = 0L
    @Volatile
    private var forcedWindowStartMs: Long = 0L
    @Volatile
    private var forcedBurstCount: Int = 0

    private fun computeForcedSleepMs(fallbackBackoffMs: Long, jitterMs: Long): Long {
        val now = System.currentTimeMillis()
        val burstSleep = if (now - forcedWindowStartMs > 15_000L) {
            forcedWindowStartMs = now
            forcedBurstCount = 1
            150L
        } else {
            forcedBurstCount += 1
            // Storm-breaker matching SocialWireClient: >=3 forced reconnects within 15s -> exponential backoff
            if (forcedBurstCount >= 3) {
                fallbackBackoffMs.coerceAtLeast(2_000L)
            } else {
                150L
            }
        }
        return burstSleep + jitterMs.coerceIn(0L, 5_000L)
    }

    @Volatile
    var backgroundPowerSave: Boolean = false

    @Volatile
    private var socket: SSLSocket? = null

    @Volatile
    private var outStream: OutputStream? = null

    @Volatile
    private var currentNodeId: String = ""

    @Volatile
    private var currentEndpointUrl: String = ""

    @Volatile
    private var gatewayPeerId: String = initialGatewayPeerId.trim().ifBlank { DEFAULT_GATEWAY_PEER_ID }

    @Volatile
    private var negotiatedDomainId: String = ""

    fun isConnected(): Boolean = connected.get()

    fun currentNodeId(): String = currentNodeId

    fun gatewayPeerId(): String = gatewayPeerId

    fun getOnlineSnapshotJson(): String = bridgeRouter.buildOnlineSnapshotJson()

    fun markPresenceNonAuthoritative() {
        bridgeRouter.markNonAuthoritative()
    }

    fun isPresenceAuthoritative(): Boolean = bridgeRouter.isPresenceAuthoritative()

    private fun currentActiveNodeKey(): String {
        val nodeId = currentNodeId.trim()
        if (nodeId.isNotEmpty()) return "node:${nodeId.lowercase(Locale.ROOT)}"
        val url = CloudNodeHealthTracker.normalizeUrl(currentEndpointUrl)
        return if (url.isNotEmpty()) "url:$url" else ""
    }

    private fun cancelEmptyCloudProbe() {
        synchronized(emptyCloudProbeLock) {
            emptyCloudProbeFuture.getAndSet(null)?.cancel(false)
        }
    }

    private fun scheduleEmptyCloudProbe(connGen: Long) {
        if (!running.get() || pingExecutor.isShutdown) return
        if (activeEndpoints.size <= 1) return
        if (activeConnectionGen != connGen || !connected.get()) return
        synchronized(emptyCloudProbeLock) {
            emptyCloudProbeFuture.getAndSet(null)?.cancel(false)
            if (!running.get() || pingExecutor.isShutdown) return
            if (activeConnectionGen != connGen || !connected.get()) return
            try {
                val next = pingExecutor.schedule(
                    Runnable {
                        if (!running.get() || activeConnectionGen != connGen || !connected.get()) return@Runnable
                        if (!bridgeRouter.isPresenceAuthoritative()) return@Runnable
                        val onlineNow = bridgeRouter.onlinePeers()
                        val nodeKey = currentActiveNodeKey()
                        if (onlineNow.isNotEmpty()) {
                            healthTracker.onOnlinePeersObserved(connGen, nodeKey, onlineNow.size)
                            return@Runnable
                        }
                        val epsSnapshot = synchronized(cursorLock) { activeEndpoints }
                        val decision = healthTracker.evaluateEmptyCloudFailover(
                            connGen = connGen,
                            nodeKey = nodeKey,
                            onlineBridgeCount = 0,
                            endpoints = epsSnapshot,
                            resolvedNodeIds = endpointNodeIds,
                        )
                        if (decision.shouldSwitch) {
                            applySwitchDecisionAndReconnect(
                                decision = decision,
                                statusHint = "当前云节点未见在线电脑，正在切换云节点探测...",
                            )
                        }
                    },
                    EMPTY_CLOUD_PROBE_DELAY_MS,
                    TimeUnit.MILLISECONDS,
                )
                emptyCloudProbeFuture.set(next)
            } catch (_: Exception) {
            }
        }
    }

    private fun applySwitchDecisionAndReconnect(
        decision: CloudSwitchDecision,
        statusHint: String,
    ) {
        if (!decision.shouldSwitch || !running.get()) return
        val targetIdx = synchronized(cursorLock) {
            val eps = activeEndpoints
            if (eps.isEmpty()) return
            val clamped = decision.targetIndex.coerceIn(0, eps.lastIndex)
            endpointCursor = clamped
            clamped
        }
        CatLinkDiagLogger.log(
            "WARN",
            "Relay5G",
            "Health failover switching cloud: reason=${decision.reason} quarantined=${decision.quarantinedNodeKey} (${decision.quarantineDurationMs}ms) -> cursor=$targetIdx (${decision.targetNodeKey})"
        )
        pendingForcedStatusMessage = statusHint
        triggerHotSwitchReconnect("health:${decision.reason}")
    }

    private fun handleCloudDirectFrameTimeout(connGen: Long, nodeKey: String, opLabel: String) {
        if (!running.get() || connGen <= 0L) return
        val epsSnapshot = synchronized(cursorLock) { activeEndpoints }
        val decision = healthTracker.recordCloudDirectFrameTimeout(
            connGen = connGen,
            nodeKey = nodeKey,
            endpoints = epsSnapshot,
            resolvedNodeIds = endpointNodeIds,
            opLabel = opLabel,
        )
        if (decision.shouldSwitch) {
            applySwitchDecisionAndReconnect(
                decision = decision,
                statusHint = "检测到云节点响应超时，正在自动切换健康云节点...",
            )
        } else if (decision.quarantinedNodeKey.isNotEmpty()) {
            CatLinkDiagLogger.log(
                "WARN",
                "Relay5G",
                "Cloud frame timeout ($opLabel) quarantined ${decision.quarantinedNodeKey} (${decision.quarantineDurationMs}ms), switch skipped: ${decision.reason}"
            )
        }
    }

    fun probeEmptyCloudIfForegroundEligible() {
        val gen = activeConnectionGen
        if (!running.get() || !connected.get() || gen <= 0L) return
        if (activeEndpoints.size <= 1) return
        if (!bridgeRouter.isPresenceAuthoritative()) return
        if (bridgeRouter.onlinePeers().isNotEmpty()) return
        scheduleEmptyCloudProbe(gen)
    }

    private fun handleRpcTimeout(
        connGen: Long,
        nodeKey: String,
        attemptedPeerCount: Int,
        exhaustedAllOnlinePeers: Boolean,
        rpcLabel: String,
        immediateIfNoPriorSuccess: Boolean = false,
        singleLongOpTrip: Boolean = false,
    ) {
        if (!running.get() || connGen <= 0L) return
        val epsSnapshot = synchronized(cursorLock) { activeEndpoints }
        val decision = healthTracker.recordRpcTimeout(
            connGen = connGen,
            nodeKey = nodeKey,
            attemptedPeerCount = attemptedPeerCount,
            exhaustedAllOnlinePeers = exhaustedAllOnlinePeers,
            endpoints = epsSnapshot,
            resolvedNodeIds = endpointNodeIds,
            rpcLabel = rpcLabel,
            immediateIfNoPriorSuccess = immediateIfNoPriorSuccess,
            singleLongOpTrip = singleLongOpTrip,
        )
        if (decision.shouldSwitch) {
            applySwitchDecisionAndReconnect(
                decision = decision,
                statusHint = "当前云节点链路响应超时，正在自动切换健康云节点...",
            )
        }
    }

    private fun cancelOfflineDebounce() {
        synchronized(offlineDebounceLock) {
            offlineDebounceFuture.getAndSet(null)?.cancel(false)
        }
    }

    private fun scheduleOfflineDebounce(connGen: Long, delayMs: Long) {
        synchronized(offlineDebounceLock) {
            offlineDebounceFuture.getAndSet(null)?.cancel(false)
            if (!running.get() || pingExecutor.isShutdown) return
            if (activeConnectionGen != connGen) return
            val safeDelay = delayMs.coerceAtLeast(1L)
            try {
                val next = pingExecutor.schedule(
                    Runnable {
                        if (!running.get() || activeConnectionGen != connGen) return@Runnable
                        val flushed = bridgeRouter.flushExpiredOfflineDebounces(connGen)
                        if (!flushed.accepted) return@Runnable
                        for (ev in flushed.events) {
                            try {
                                onRealtimeEvent(ev)
                            } catch (_: Throwable) {
                            }
                        }
                        val remainingDelay = flushed.pendingOfflineDelayMs
                        if (remainingDelay != null && running.get() && activeConnectionGen == connGen) {
                            scheduleOfflineDebounce(connGen, remainingDelay)
                        } else if (running.get() && activeConnectionGen == connGen && bridgeRouter.isPresenceAuthoritative() && bridgeRouter.onlinePeers().isEmpty()) {
                            scheduleEmptyCloudProbe(connGen)
                        }
                    },
                    safeDelay,
                    TimeUnit.MILLISECONDS,
                )
                offlineDebounceFuture.set(next)
            } catch (_: Exception) {
            }
        }
    }

    fun setPowerSaveMode(enabled: Boolean) {
        val changed = backgroundPowerSave != enabled
        backgroundPowerSave = enabled
        val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(enabled)
        try {
            socket?.soTimeout = timing.readIdleTimeoutMs
        } catch (_: Exception) {
        }
        if (changed && running.get()) {
            CatLinkDiagLogger.log(
                "INFO",
                "Relay5G",
                "PowerSave mode updated: background=$enabled ping=${timing.pingIntervalMs}ms pongTimeout=${timing.pongTimeoutMs}ms"
            )
            val now = System.currentTimeMillis()
            val lastPing = lastPingSentAtMs.get()
            val nextDelay = if (lastPing > 0L) {
                val minDelay = if (enabled) 5_000L else 1_000L
                (timing.pingIntervalMs - (now - lastPing)).coerceIn(minDelay, timing.pingIntervalMs)
            } else {
                timing.pingIntervalMs
            }
            rescheduleHeartbeat(nextDelay)
        }
    }

    fun start() {
        if (!running.compareAndSet(false, true)) return
        val initialTiming = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
        CatLinkDiagLogger.log(
            "INFO",
            "Relay5G",
            "Starting 5G transport (endpoints=${activeEndpoints.size} background=$backgroundPowerSave ping=${initialTiming.pingIntervalMs}ms)"
        )
        ioExecutor.execute { connectAndReadLoop() }
        rescheduleHeartbeat(initialTiming.pingIntervalMs)
    }

    private fun rescheduleHeartbeat(delayMs: Long) {
        synchronized(pingScheduleLock) {
            scheduledPingFuture.getAndSet(null)?.cancel(false)
            if (!running.get() || pingExecutor.isShutdown) return
            val safeDelay = delayMs.coerceAtLeast(1_000L)
            try {
                val next = pingExecutor.schedule(
                    Runnable { runHeartbeatTick() },
                    safeDelay,
                    TimeUnit.MILLISECONDS,
                )
                scheduledPingFuture.set(next)
            } catch (_: Exception) {
            }
        }
    }

    private fun runHeartbeatTick() {
        if (!running.get()) return
        val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
        var nextDelayMs = timing.pingIntervalMs
        if (connected.get()) {
            val now = System.currentTimeMillis()
            val lastPong = lastPongAtMs.get()
            if (lastPong > 0L && now - lastPong > timing.pongTimeoutMs) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "Relay5G",
                    "PONG timeout (${now - lastPong}ms > ${timing.pongTimeoutMs}ms), closing zombie socket"
                )
                closeActiveSocket("pong_timeout")
                rescheduleHeartbeat(timing.pingIntervalMs)
                return
            }
            val lastPing = lastPingSentAtMs.get()
            val elapsedSincePing = if (lastPing > 0L) now - lastPing else timing.pingIntervalMs
            if (elapsedSincePing >= timing.pingIntervalMs - 500L) {
                try {
                    val ping = JSONObject()
                        .put("seq", pingSeq.incrementAndGet())
                        .put("client_ts_ms", now)
                        .toString()
                    sendFrame(FRAME_PING, ping.toByteArray(Charsets.UTF_8))
                    lastPingSentAtMs.set(now)
                } catch (e: Throwable) {
                    if (e is OutOfMemoryError) throw e
                    CatLinkDiagLogger.log(
                        "WARN",
                        "Relay5G",
                        "PING failed: ${e.javaClass.simpleName}: ${e.message ?: "write_error"}"
                    )
                    closeActiveSocket("ping_failed")
                }
            } else {
                nextDelayMs = (timing.pingIntervalMs - elapsedSincePing).coerceAtLeast(1_000L)
            }
        }
        rescheduleHeartbeat(nextDelayMs)
    }

    private fun snapshotEndpointsAndCurrent(): Pair<List<RelayEndpoint>, Int> {
        synchronized(cursorLock) {
            val eps = activeEndpoints
            if (eps.isEmpty()) return eps to 0
            val idx = ((endpointCursor % eps.size) + eps.size) % eps.size
            endpointCursor = idx
            return eps to idx
        }
    }

    private fun currentEndpointIndex(): Int {
        synchronized(cursorLock) {
            val eps = activeEndpoints
            if (eps.isEmpty()) return 0
            return ((endpointCursor % eps.size) + eps.size) % eps.size
        }
    }

    /**
     * Hot-updates the candidate cloud_rpc endpoint set without tearing down a healthy active
     * connection unless the currently connected node is draining, retired, removed, or rotated.
     */
    fun updateEndpoints(
        newEndpoints: List<RelayEndpoint>,
        drainingNodeIds: Set<String> = emptySet(),
        reason: String = "topology_update",
    ): Boolean {
        val sanitized = newEndpoints.filter { it.url.isNotBlank() && it.mode == "cloud_rpc" }
        if (sanitized.isEmpty()) return false
        val decision: EndpointDriftDecision
        val nextUrls: Set<String>
        synchronized(cursorLock) {
            decision = CloudTopologyReconciler.computeEndpointDriftDecision(
                currentEndpoints = activeEndpoints,
                newEndpoints = sanitized,
                isConnected = connected.get(),
                activeNodeId = currentNodeId,
                activeEndpointUrl = currentEndpointUrl,
                drainingNodeIds = drainingNodeIds,
            )
            activeEndpoints = sanitized
            val rawPreferred = decision.preferredIndex.coerceIn(0, sanitized.lastIndex)
            endpointCursor = if (!connected.get() || decision.shouldReconnectNow) {
                healthTracker.pickPreferredEndpointIndex(
                    endpoints = sanitized,
                    resolvedNodeIds = endpointNodeIds,
                    currentIndex = rawPreferred,
                    preferAdvance = false,
                )
            } else {
                rawPreferred
            }
            nextUrls = sanitized.map { it.url }.toSet()
        }
        val staleUrls = endpointNodeIds.keys.filter { it !in nextUrls }
        for (u in staleUrls) {
            endpointNodeIds.remove(u)
        }
        healthTracker.pruneRemovedEndpoints(sanitized, endpointNodeIds)
        if (decision.endpointsChanged || decision.shouldReconnectNow) {
            CatLinkDiagLogger.log(
                "INFO",
                "Relay5G",
                "Hot-updated 5G endpoints (reason=$reason, count=${sanitized.size}, changed=${decision.endpointsChanged}, reconnectNow=${decision.shouldReconnectNow}, decision=${decision.reason})"
            )
        }
        if (decision.shouldReconnectNow && running.get()) {
            triggerHotSwitchReconnect("drift:${decision.reason}")
        }
        return decision.endpointsChanged || decision.shouldReconnectNow
    }

    private fun triggerHotSwitchReconnect(reason: String) {
        if (!running.get()) return
        val cleanReason = reason.trim().ifBlank { "hot_switch" }
        CatLinkDiagLogger.log(
            "INFO",
            "Relay5G",
            "Hot-switching 5G socket: $cleanReason (targetCursor=${currentEndpointIndex()})"
        )
        reconnectRequested.set(true)
        closeActiveSocket("hot_switch:$cleanReason")
        ioThreadRef.get()?.interrupt()
    }

    fun forceReconnect(reason: String) {
        if (!running.get()) return
        val cleanReason = reason.trim().ifBlank { "manual" }
        val isManual = CloudNodeHealthTracker.isManualReconnectReason(cleanReason)
        val curKey = currentActiveNodeKey()
        synchronized(cursorLock) {
            if (activeEndpoints.size > 1) {
                endpointCursor = healthTracker.pickPreferredEndpointIndex(
                    endpoints = activeEndpoints,
                    resolvedNodeIds = endpointNodeIds,
                    currentIndex = endpointCursor,
                    currentNodeKey = curKey,
                    preferAdvance = isManual,
                )
            }
        }
        CatLinkDiagLogger.log(
            "INFO",
            "Relay5G",
            "forceReconnect requested: $cleanReason (manual=$isManual nextCursor=${currentEndpointIndex()})"
        )
        pendingForcedStatusMessage = if (isManual) "正在手动切换重连云阵列..." else null
        reconnectRequested.set(true)
        closeActiveSocket("force_reconnect:$cleanReason")
        ioThreadRef.get()?.interrupt()
    }

    private fun closeSocketInstance(sock: SSLSocket?) {
        if (sock == null) return
        if (socket === sock) {
            socket = null
            outStream = null
        }
        try {
            sock.close()
        } catch (_: Exception) {
        }
    }

    private fun closeActiveSocket(reason: String) {
        val wasConnected = connected.getAndSet(false)
        cancelEmptyCloudProbe()
        currentNodeId = ""
        currentEndpointUrl = ""
        val oldSock = socket
        socket = null
        outStream = null
        if (wasConnected || oldSock != null) {
            CatLinkDiagLogger.log("WARN", "Relay5G", "Closing active socket: $reason")
        }
        try {
            oldSock?.close()
        } catch (_: Exception) {
        }
    }

    fun stop() {
        running.set(false)
        reconnectRequested.set(false)
        synchronized(pingScheduleLock) {
            scheduledPingFuture.getAndSet(null)?.cancel(false)
        }
        cancelOfflineDebounce()
        cancelEmptyCloudProbe()
        val stopGen = bridgeRouter.onDisconnected()
        activeConnectionGen = stopGen
        healthTracker.invalidateConnection(stopGen)
        closeActiveSocket("stop")
        failAllInflight(IllegalStateException("5G cloud transport closed"))
        devicePrivacySnapshots.clear()
        ioThreadRef.get()?.interrupt()
        pingExecutor.shutdownNow()
        ioExecutor.shutdownNow()
    }

    private fun failAllInflight(err: Throwable) {
        for ((_, fut) in pendingRpcs) {
            fut.completeExceptionally(err)
        }
        pendingRpcs.clear()

        for ((_, fut) in pendingBundleOps) {
            fut.completeExceptionally(err)
        }
        pendingBundleOps.clear()

        for ((_, fut) in pendingBundleOpsByBundleId) {
            fut.completeExceptionally(err)
        }
        pendingBundleOpsByBundleId.clear()

        for ((_, dl) in pendingDownloads) {
            dl.fail(err)
        }
        pendingDownloads.clear()

        for ((_, abortRef) in activeUploadChunkAborts) {
            abortRef.compareAndSet(null, err)
        }
    }

    fun dispatchRpc(
        method: String,
        path: String,
        query: Map<String, String>,
        bodyJson: String?,
        timeoutMs: Long = 15_000L,
        pinnedMachineId: String? = null,
    ): RpcHttpResponse {
        if (!connected.get()) {
            throw IllegalStateException("云阵列 443 加密通道尚未就绪")
        }
        val reqConnGen = activeConnectionGen
        val reqNodeKey = currentActiveNodeKey()
        val upperMethod = method.uppercase(Locale.ROOT)
        val decision = bridgeRouter.resolveRoute(
            method = upperMethod,
            path = path,
            query = query,
            bodyJson = bodyJson,
            pinnedMachineHeader = pinnedMachineId,
        )
        when (decision) {
            is BridgeRouteDecision.OfflineTarget,
            is BridgeRouteDecision.NoOnlineBridge,
            is BridgeRouteDecision.InvalidTarget -> {
                return RpcHttpResponse(
                    status = bridgeRouter.httpStatusForDecision(decision),
                    bodyJson = bridgeRouter.buildOfflineEnvelopeJson(decision),
                )
            }
            is BridgeRouteDecision.FallbackLegacy -> {
                val parsedBody = parseRpcRequestBody(bodyJson)
                val targetEntity = decision.targetRpcEntity.ifBlank { rpcEntity }
                val isImportBundleRpc = upperMethod == "POST" && path == "/api/v1/files/import-bundle"
                val rawResp = try {
                    sendSingleRpcAttempt(
                        upperMethod = upperMethod,
                        path = path,
                        query = query,
                        parsedBody = parsedBody,
                        targetRpcEntity = targetEntity,
                        timeoutMs = timeoutMs,
                    )
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    if (isTimeoutThrowable(t)) {
                        handleRpcTimeout(
                            connGen = reqConnGen,
                            nodeKey = reqNodeKey,
                            attemptedPeerCount = 1,
                            exhaustedAllOnlinePeers = false,
                            rpcLabel = "$upperMethod $path",
                            singleLongOpTrip = isImportBundleRpc,
                        )
                    }
                    throw t
                }
                healthTracker.onBusinessSuccess(reqConnGen, reqNodeKey)
                return enrichRpcResponseWithPeer(rawResp, null)
            }
            is BridgeRouteDecision.RouteTo -> {
                val parsedBody = parseRpcRequestBody(bodyJson)
                val isIdempotentRead = upperMethod == "GET" || upperMethod == "HEAD"
                val hasExplicitPin = !pinnedMachineId.isNullOrBlank()
                val allowTimeoutFallback = isIdempotentRead && !hasExplicitPin
                val attempts = if (allowTimeoutFallback && decision.fallbackPeers.isNotEmpty()) {
                    val list = ArrayList<Pair<OnlineBridgePeer, String>>(1 + decision.fallbackPeers.size)
                    list.add(decision.peer to decision.targetRpcEntity)
                    for (fb in decision.fallbackPeers) {
                        list.add(fb to bridgeRouter.rpcEntityForPeer(fb))
                    }
                    list
                } else {
                    listOf(decision.peer to decision.targetRpcEntity)
                }

                val isImportBundleRpc = upperMethod == "POST" && path == "/api/v1/files/import-bundle"
                val isDirectedWriteRpc = upperMethod != "GET" && upperMethod != "HEAD" && (hasExplicitPin || path.startsWith("/api/v1/messages"))
                val perAttemptTimeoutMs = if (allowTimeoutFallback && attempts.size > 1) {
                    minOf(timeoutMs, MULTI_PEER_FALLBACK_HOP_TIMEOUT_MS)
                } else {
                    timeoutMs
                }

                var timedOutPeers = 0
                for (idx in attempts.indices) {
                    val (attemptPeer, targetEntity) = attempts[idx]
                    try {
                        val rawResp = sendSingleRpcAttempt(
                            upperMethod = upperMethod,
                            path = path,
                            query = query,
                            parsedBody = parsedBody,
                            targetRpcEntity = targetEntity,
                            timeoutMs = perAttemptTimeoutMs,
                        )
                        bridgeRouter.clearTemporaryFailure(attemptPeer.peerId)
                        // Only direct (zero-timeout) PC replies reset consecutive timeout counter;
                        // fallback after primary timeout must not mask an asymmetric blackhole on the primary PC.
                        if (timedOutPeers == 0) {
                            healthTracker.onBusinessSuccess(reqConnGen, reqNodeKey)
                        }
                        return enrichRpcResponseWithPeer(rawResp, attemptPeer)
                    } catch (t: Throwable) {
                        if (t is OutOfMemoryError) throw t
                        val timedOut = isTimeoutThrowable(t)
                        if (timedOut) {
                            timedOutPeers += 1
                        }
                        if (allowTimeoutFallback && timedOut) {
                            bridgeRouter.recordTemporaryFailure(attemptPeer.peerId)
                            if (idx + 1 < attempts.size) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Relay5G",
                                    "Read RPC $upperMethod $path timed out on ${attemptPeer.machineId} (${attemptPeer.peerId}), trying fallback peer"
                                )
                                continue
                            }
                        }
                        if (timedOut) {
                            handleRpcTimeout(
                                connGen = reqConnGen,
                                nodeKey = reqNodeKey,
                                attemptedPeerCount = timedOutPeers,
                                exhaustedAllOnlinePeers = allowTimeoutFallback && timedOutPeers >= attempts.size && attempts.size >= 2,
                                rpcLabel = "$upperMethod $path",
                                immediateIfNoPriorSuccess = isDirectedWriteRpc,
                                singleLongOpTrip = isImportBundleRpc,
                            )
                        }
                        throw t
                    }
                }
                throw IllegalStateException("5G RPC $upperMethod $path 无可用目标节点")
            }
        }
    }

    private fun parseRpcRequestBody(bodyJson: String?): Any? {
        if (bodyJson.isNullOrBlank()) return null
        val trimmed = bodyJson.trim()
        return try {
            when {
                trimmed.startsWith("{") -> JSONObject(trimmed)
                trimmed.startsWith("[") -> JSONArray(trimmed)
                else -> bodyJson
            }
        } catch (_: Exception) {
            bodyJson
        }
    }

    private fun isTimeoutThrowable(t: Throwable): Boolean {
        var cur: Throwable? = t
        var depth = 0
        while (cur != null && depth < 8) {
            if (cur is TimeoutException || cur is SocketTimeoutException) return true
            cur = cur.cause
            depth++
        }
        return false
    }

    private fun enrichRpcResponseWithPeer(
        rawResp: RpcHttpResponse,
        attemptPeer: OnlineBridgePeer?,
    ): RpcHttpResponse {
        val replyPeerId = rawResp.handledByPeerId?.trim()?.takeIf { it.isNotEmpty() }
        val knownReplyPeer = if (replyPeerId != null) {
            bridgeRouter.onlinePeers().firstOrNull { it.peerId == replyPeerId }
        } else {
            null
        }
        val finalPeerId = replyPeerId ?: attemptPeer?.peerId
        val finalMachineId = knownReplyPeer?.machineId
            ?: rawResp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() }
            ?: attemptPeer?.machineId
        return rawResp.copy(
            handledByMachine = finalMachineId,
            handledByPeerId = finalPeerId,
        )
    }

    private fun sendSingleRpcAttempt(
        upperMethod: String,
        path: String,
        query: Map<String, String>,
        parsedBody: Any?,
        targetRpcEntity: String,
        timeoutMs: Long,
    ): RpcHttpResponse {
        if (!connected.get()) {
            throw IllegalStateException("云阵列 443 加密通道尚未就绪")
        }
        val nowMs = System.currentTimeMillis()
        val reqId = "rpc_${nowMs}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val proofV2 = CatLinkRelayCrypto.computeRpcTokenProofV2(
            authToken = authToken,
            reqId = reqId,
            tsMs = nowMs,
            method = upperMethod,
            path = path,
            query = query,
            body = parsedBody,
            replyEntity = ownerEntity,
        )
        val future = CompletableFuture<RpcHttpResponse>()
        pendingRpcs[reqId] = future

        try {
            val reqObj = JSONObject()
            reqObj.put("req_id", reqId)
            reqObj.put("ts_ms", nowMs)
            reqObj.put("method", upperMethod)
            reqObj.put("path", path)
            val qObj = JSONObject()
            for ((k, v) in query) qObj.put(k, v)
            reqObj.put("query", qObj)
            reqObj.put("body", parsedBody ?: JSONObject.NULL)
            reqObj.put("reply_entity", ownerEntity)
            reqObj.put("token_proof_v2", proofV2)
            reqObj.put("token_proof", proofV2)

            val plainPayload = JSONObject()
                .put("op", "catlink_rpc")
                .put("source", peerId)
                .put("recipients", JSONArray().put(targetRpcEntity))
                .put("body", reqObj.toString())
                .toString()

            val msgId = "msg_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
            val createdAt = System.currentTimeMillis()
            val rawPlain = plainPayload.toByteArray(Charsets.UTF_8)
            val env = if (clusterSecret.isNotBlank()) {
                val nonce = ByteArray(12).also { random.nextBytes(it) }
                val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, targetRpcEntity)
                val aad = CatLinkRelayCrypto.buildEnvelopeAad(msgId, peerId, targetRpcEntity, "system_control", createdAt)
                val encrypted = CatLinkRelayCrypto.chacha20Poly1305Encrypt(key, nonce, rawPlain, aad)

                JSONObject()
                    .put("msg_id", msgId)
                    .put("dedupe_key", "catlink-rpc-req:$reqId")
                    .put("from_peer", peerId)
                    .put("from_machine", machineId)
                    .put("target_entity", targetRpcEntity)
                    .put("origin_kind", "system_control")
                    .put("created_at_ms", createdAt)
                    .put("compression", "none")
                    .put("nonce_hex", CatLinkRelayCrypto.toHex(nonce))
                    .put("ciphertext_b64", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                    .put("plain_sha256", CatLinkRelayCrypto.sha256Hex(rawPlain))
            } else {
                val tenantAuth = tenantAuthProvider?.invoke()
                    ?: throw IllegalStateException("无 cluster_secret 模式下缺少租户 v3 加密凭据")
                val effectiveDomainId = negotiatedDomainId.ifBlank { tenantAuth.domainId }
                val tenantPeer = "${tenantAuth.uid}:${tenantAuth.deviceId}"
                val encV3 = io.github.jurybu.catlink.social.LogicalArrayCodec.encryptTenantEnvelopeV3(
                    accountMasterSeed32 = tenantAuth.accountMasterSeed32,
                    deviceEd25519Seed32 = tenantAuth.deviceEd25519Seed32,
                    domainId = effectiveDomainId,
                    tenantUid = tenantAuth.uid,
                    targetEntity = targetRpcEntity,
                    msgId = msgId,
                    fromPeer = tenantPeer,
                    originKind = "system_control",
                    compression = "none",
                    createdAtMs = createdAt,
                    plaintextBytes = rawPlain,
                )
                JSONObject()
                    .put("msg_id", msgId)
                    .put("dedupe_key", "catlink-rpc-req:$reqId")
                    .put("domain_id", effectiveDomainId)
                    .put("from_uid", tenantAuth.uid)
                    .put("from_peer", tenantPeer)
                    .put("from_machine", machineId)
                    .put("target_entity", targetRpcEntity)
                    .put("origin_kind", "system_control")
                    .put("enc_scheme", encV3.encScheme)
                    .put("msg_salt_hex", encV3.msgSaltHex)
                    .put("nonce_hex", encV3.nonceHex)
                    .put("ciphertext_b64", encV3.ciphertextB64)
                    .put("plain_sha256", encV3.plainSha256)
                    .put("sender_sig_hex", encV3.senderSigHex)
                    .put("sender_device_cert", tenantAuth.deviceCert.toJson())
                    .put("created_at_ms", createdAt)
                    .put("compression", "none")
            }

            sendFrame(FRAME_RELAY_ENVELOPE, env.toString().toByteArray(Charsets.UTF_8))
            val resp = awaitFuture(future, timeoutMs, "5G RPC $upperMethod $path")
            if (path == "/api/v1/status" && resp.status in 200..299) {
                maybeUpdateGatewayPeerIdFromStatus(resp.bodyJson)
            }
            return resp
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Relay5G",
                "RPC $upperMethod $path (target=$targetRpcEntity) failed: ${t.javaClass.simpleName}: ${t.message ?: "error"}"
            )
            throw t
        } finally {
            pendingRpcs.remove(reqId, future)
        }
    }

    private fun injectHandledByMachineIntoDataJson(bodyJson: String, machineId: String): String {
        return try {
            val root = JSONObject(bodyJson)
            val dataObj = root.optJSONObject("data")
            if (dataObj != null) {
                if (dataObj.isNull("handled_by_machine") || dataObj.optString("handled_by_machine", "").trim().isEmpty()) {
                    dataObj.put("handled_by_machine", machineId)
                }
                root.toString()
            } else {
                bodyJson
            }
        } catch (_: Exception) {
            bodyJson
        }
    }

    private fun isSourceMachineOfflineResponse(bodyJson: String): Boolean {
        if (bodyJson.isBlank()) return false
        return try {
            val root = JSONObject(bodyJson)
            val code = root.optString("error_code", "").trim()
            code == "SOURCE_MACHINE_OFFLINE"
        } catch (_: Exception) {
            bodyJson.contains("SOURCE_MACHINE_OFFLINE")
        }
    }

    /**
     * Streaming 5G attachment upload using CBIN-V1 chunked ChaCha20-Poly1305 + native 0x20..0x22 bundle frames,
     * followed by /api/v1/files/import-bundle RPC so the home gateway pulls and verifies the bundle.
     * Peak heap usage stays bounded (< 512 KiB per AEAD chunk) even for 64 MiB files.
     */
    fun uploadFileOver5g(
        input: InputStream,
        contentLength: Long,
        fileName: String,
        mimeType: String,
        scope: String,
        tempDir: File,
        pinnedMachineId: String? = null,
        isCancelled: (() -> Boolean)? = null,
        onWireBytesSent: ((Long) -> Unit)? = null,
    ): RpcHttpResponse {
        if (!connected.get()) {
            throw IllegalStateException("云阵列 443 加密通道尚未就绪")
        }
        if (isCancelled?.invoke() == true) {
            throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
        }
        if (contentLength <= 0L) {
            throw IllegalArgumentException("上传文件不能为空")
        }
        val normalizedScope = if (scope.equals("transfer", ignoreCase = true)) "transfer" else "uploads"
        // Pre-check bridge availability BEFORE allocating semaphore, encrypting, or uploading any bytes via 0x20.
        val routeDecision = bridgeRouter.resolveRoute(
            method = "POST",
            path = "/api/v1/files/upload",
            query = mapOf("scope" to normalizedScope),
            bodyJson = null,
            pinnedMachineHeader = pinnedMachineId,
        )
        when (routeDecision) {
            is BridgeRouteDecision.OfflineTarget,
            is BridgeRouteDecision.NoOnlineBridge,
            is BridgeRouteDecision.InvalidTarget -> {
                return RpcHttpResponse(
                    status = bridgeRouter.httpStatusForDecision(routeDecision),
                    bodyJson = bridgeRouter.buildOfflineEnvelopeJson(routeDecision),
                )
            }
            is BridgeRouteDecision.RouteTo,
            is BridgeRouteDecision.FallbackLegacy -> Unit
        }
        val selectedPeer = (routeDecision as? BridgeRouteDecision.RouteTo)?.peer
        val expectedReceiverPeers = if (selectedPeer != null) {
            bridgeRouter.findOnlinePeersForMachine(selectedPeer.machineId)
                .map { it.peerId }
                .distinct()
                .ifEmpty { listOf(selectedPeer.peerId) }
        } else {
            listOf(gatewayPeerId)
        }

        val isTenantV3 = clusterSecret.isBlank()
        val maxPlainBytes = if (isTenantV3) {
            io.github.jurybu.catlink.social.SocialCrypto.CBIN_V2_MAX_PLAIN_BYTES
        } else {
            CatLinkRelayCrypto.CBIN_MAX_PLAIN_TOTAL_BYTES
        }
        if (contentLength > maxPlainBytes) {
            val limitMiB = maxPlainBytes / (1024L * 1024L)
            throw IllegalArgumentException("5G 单文件大小不能超过 $limitMiB MiB")
        }

        val acquired = try {
            bundleTransferSemaphore.tryAcquire(BUNDLE_SEMAPHORE_ACQUIRE_TIMEOUT_SEC, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw IllegalStateException("等待 5G 传输通道时被中断", e)
        }
        if (!acquired) {
            throw IllegalStateException("当前并发大文件传输过多，请稍后重试")
        }

        if (!tempDir.exists()) {
            tempDir.mkdirs()
        }
        val bundleId = "cb_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        val tempEncFile = File(tempDir, "catlink_up_${bundleId}.cbin.tmp")
        val dynamicTimeoutMs = computeBundleTimeoutMs(contentLength)

        try {
            if (isCancelled?.invoke() == true) {
                throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
            }
            // 1. Stream-encrypt plaintext into temporary CBIN-V1 (owner) or CBIN-V2 (secretless v3 tenant)
            val baseNonce = ByteArray(12).also { random.nextBytes(it) }
            var tenantFileKeyHex: String? = null
            val stats = if (!isTenantV3) {
                val aeadKey = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, ownerEntity)
                BufferedOutputStream(FileOutputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fos ->
                    CatLinkRelayCrypto.encryptCbinStream(
                        input = input,
                        output = fos,
                        key = aeadKey,
                        bundleId = bundleId,
                        plainTotalBytes = contentLength,
                        chunkPlainSize = CatLinkRelayCrypto.CBIN_DEFAULT_CHUNK_PLAIN_SIZE,
                        baseNonce = baseNonce,
                    )
                }
            } else {
                tenantAuthProvider?.invoke()
                    ?: throw IllegalStateException("无主密钥模式下缺少租户 v3 加密凭据")
                val fileKey = io.github.jurybu.catlink.social.SocialCrypto.randomBytes(32)
                tenantFileKeyHex = io.github.jurybu.catlink.social.SocialCrypto.toHex(fileKey).lowercase(Locale.ROOT)
                val v2Stats = BufferedOutputStream(FileOutputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fos ->
                    io.github.jurybu.catlink.social.SocialCrypto.encryptCbinV2Stream(
                        input = input,
                        output = fos,
                        fileKey32 = fileKey,
                        bundleId = bundleId,
                        plainTotalBytes = contentLength,
                        chunkPlainSize = io.github.jurybu.catlink.social.SocialCrypto.CBIN_V2_DEFAULT_CHUNK_PLAIN_SIZE,
                        baseNonce12 = baseNonce,
                    )
                }
                CbinEncryptStats(
                    totalEncryptedBytes = v2Stats.totalEncryptedBytes,
                    plainSha256 = v2Stats.plainSha256,
                    bundleSha256 = v2Stats.bundleSha256,
                    plainTotalBytes = v2Stats.plainTotalBytes,
                    chunkCount = v2Stats.chunkCount,
                )
            }

            val targetNodeId = currentNodeId
            if (isCancelled?.invoke() == true) {
                throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
            }
            if (!connected.get() || targetNodeId.isBlank()) {
                throw IllegalStateException("云阵列 443 通道在加密期间已断开，请重试")
            }

            // 2. Send 0x20 BUNDLE_UPLOAD_INIT and await cloud readiness
            val initReqId = "binit_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
            val expectedReceiversJson = JSONArray()
            for (peerId in expectedReceiverPeers) {
                expectedReceiversJson.put(peerId)
            }
            val initObj = JSONObject()
                .put("req_id", initReqId)
                .put("bundle_id", bundleId)
                .put("bundle_sha256", stats.bundleSha256)
                .put("total_bytes", stats.totalEncryptedBytes)
                .put("target_entity", ownerEntity)
                .put("expected_receivers", expectedReceiversJson)
                .put("ttl_sec", DEFAULT_BUNDLE_TTL_SEC)
            if (isTenantV3) {
                initObj.put("namespace", "tenant")
            }

            val initRes = sendBundleOpAndAwait(
                frameType = FRAME_BUNDLE_UPLOAD_INIT,
                reqId = initReqId,
                bundleId = bundleId,
                payloadObj = initObj,
                timeoutMs = BUNDLE_UPLOAD_INIT_TIMEOUT_MS,
                label = "0x20 BUNDLE_UPLOAD_INIT",
            )
            val initStatus = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(initRes, "status")
            val wireBudgetBytes = (contentLength * 85L / 100L).coerceAtLeast(if (contentLength > 0L) 1L else 0L)
            when (initStatus) {
                "ALREADY_EXISTS" -> {
                    // Identical encrypted bundle is already stored on this cloud node.
                    if (wireBudgetBytes > 0L) {
                        onWireBytesSent?.invoke(wireBudgetBytes)
                    }
                }
                "READY_TO_STREAM" -> {
                    // 3. Stream 64 KiB chunks via 0x21 BUNDLE_CHUNK hybrid frames
                    val abortRef = AtomicReference<Throwable?>(null)
                    activeUploadChunkAborts[bundleId] = abortRef
                    try {
                        val chunkBuf = ByteArray(BUNDLE_WIRE_CHUNK_BYTES)
                        var offset = 0L
                        var reportedWirePlain = 0L
                        BufferedInputStream(FileInputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fis ->
                            while (offset < stats.totalEncryptedBytes) {
                                if (isCancelled?.invoke() == true) {
                                    throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
                                }
                                abortRef.get()?.let { throw it }
                                if (!connected.get()) {
                                    throw IllegalStateException("上传分片过程中 5G 连接已断开")
                                }
                                val toRead = minOf(chunkBuf.size.toLong(), stats.totalEncryptedBytes - offset).toInt()
                                val n = fis.read(chunkBuf, 0, toRead)
                                if (n <= 0) {
                                    throw IllegalStateException("读取临时加密包意外结束 (offset=$offset/${stats.totalEncryptedBytes})")
                                }
                                val hdr = JSONObject()
                                    .put("bundle_id", bundleId)
                                    .put("offset", offset)
                                if (isTenantV3) {
                                    hdr.put("namespace", "tenant")
                                }
                                val hybridPayload = CatLinkRelayCrypto.encodeHybridFramePayload(hdr, chunkBuf, 0, n)
                                sendFrame(FRAME_BUNDLE_CHUNK, hybridPayload)
                                offset += n.toLong()
                                if (onWireBytesSent != null && wireBudgetBytes > 0L) {
                                    val mappedPlain = if (stats.totalEncryptedBytes > 0L) {
                                        (offset * wireBudgetBytes) / stats.totalEncryptedBytes
                                    } else {
                                        wireBudgetBytes
                                    }
                                    val delta = mappedPlain - reportedWirePlain
                                    if (delta > 0L) {
                                        reportedWirePlain = mappedPlain
                                        onWireBytesSent.invoke(delta)
                                    }
                                }
                            }
                        }
                        abortRef.get()?.let { throw it }
                    } finally {
                        activeUploadChunkAborts.remove(bundleId, abortRef)
                    }

                    // 4. Send 0x22 BUNDLE_COMPLETE and await cloud SHA-256 verification
                    if (isCancelled?.invoke() == true) {
                        throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
                    }
                    val finReqId = "bfin_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
                    val finObj = JSONObject()
                        .put("req_id", finReqId)
                        .put("bundle_id", bundleId)
                        .put("finish", true)
                    if (isTenantV3) {
                        finObj.put("namespace", "tenant")
                    }
                    val finRes = sendBundleOpAndAwait(
                        frameType = FRAME_BUNDLE_COMPLETE,
                        reqId = finReqId,
                        bundleId = bundleId,
                        payloadObj = finObj,
                        timeoutMs = maxOf(60_000L, dynamicTimeoutMs / 2L),
                        label = "0x22 BUNDLE_COMPLETE",
                    )
                    val finStatus = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(finRes, "status")
                    if (finStatus != "STORED" && finStatus != "ALREADY_EXISTS") {
                        val code = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(finRes, "error_code")
                            .ifBlank { "BUNDLE_FINALIZE_FAILED" }
                        val msg = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(finRes, "error_message")
                            .ifBlank { "云节点校验加密分片包失败 ($finStatus)" }
                        throw IllegalStateException("[$code] $msg")
                    }
                }
                else -> {
                    val code = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(initRes, "error_code")
                        .ifBlank { "BUNDLE_INIT_REJECTED" }
                    val msg = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(initRes, "error_message")
                        .ifBlank { "云节点拒绝分片包上传 ($initStatus)" }
                    throw IllegalStateException("[$code] $msg")
                }
            }

            // Reclaim temp encrypted file immediately before waiting on gateway import RPC
            try {
                if (tempEncFile.exists()) tempEncFile.delete()
            } catch (_: Exception) {
            }

            // 5. Notify gateway via RPC to pull, verify, decrypt and delete cloud bundle via 0x25
            if (isCancelled?.invoke() == true) {
                throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
            }
            val importBody = JSONObject()
                .put("bundle_id", bundleId)
                .put("node_id", targetNodeId)
                .put("name", fileName.ifBlank { "upload.bin" })
                .put("mime", mimeType.ifBlank { "application/octet-stream" })
                .put("scope", normalizedScope)
                .put("total_bytes", stats.totalEncryptedBytes)
                .put("bundle_sha256", stats.bundleSha256)
                .put("sha256", stats.bundleSha256)
                .put("plain_sha256", stats.plainSha256)
            if (isTenantV3) {
                importBody.put("cbin_version", 2)
                importBody.put("file_key_hex", tenantFileKeyHex!!)
                importBody.put("namespace", "tenant")
            }

            val importResp = dispatchRpc(
                method = "POST",
                path = "/api/v1/files/import-bundle",
                query = emptyMap(),
                bodyJson = importBody.toString(),
                timeoutMs = dynamicTimeoutMs,
                pinnedMachineId = selectedPeer?.machineId ?: pinnedMachineId,
            )
            val isHandledResponse = importResp.status in 200..499
            val finalMachine = if (isHandledResponse) {
                importResp.handledByMachine ?: selectedPeer?.machineId
            } else {
                importResp.handledByMachine
            }
            val finalPeer = if (isHandledResponse) {
                importResp.handledByPeerId ?: selectedPeer?.peerId
            } else {
                importResp.handledByPeerId
            }
            val finalBody = if (importResp.status in 200..299 && !finalMachine.isNullOrBlank()) {
                injectHandledByMachineIntoDataJson(importResp.bodyJson, finalMachine)
            } else {
                importResp.bodyJson
            }
            return importResp.copy(
                bodyJson = finalBody,
                handledByMachine = finalMachine,
                handledByPeerId = finalPeer,
            )
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Relay5G",
                "5G upload failed (scope=$scope bytes=$contentLength): ${t.javaClass.simpleName}: ${t.message ?: "error"}"
            )
            throw t
        } finally {
            try {
                if (tempEncFile.exists()) tempEncFile.delete()
            } catch (_: Exception) {
            }
            bundleTransferSemaphore.release()
        }
    }

    /**
     * Streams a single chunk part (<= 16 MiB) over 5G using existing CBIN-V1/V2 0x20..0x22 bundle frames,
     * then notifies the home gateway via `/api/v1/files/uploads/:upload_id/import-part` so the gateway
     * writes the slice at offset and immediately deletes the cloud bundle via 0x25.
     */
    fun uploadChunkPartOver5g(
        uploadId: String,
        partIndex: Int,
        input: InputStream,
        contentLength: Long,
        partSha256: String?,
        tempDir: File,
        pinnedMachineId: String? = null,
        isCancelled: (() -> Boolean)? = null,
        onWireBytesSent: ((Long) -> Unit)? = null,
    ): RpcHttpResponse {
        if (!connected.get()) {
            throw IllegalStateException("云阵列 443 加密通道尚未就绪")
        }
        if (isCancelled?.invoke() == true) {
            throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
        }
        if (!io.github.jurybu.catlink.files.ChunkedTransferEngine.isValidUploadId(uploadId) || partIndex < 0) {
            return RpcHttpResponse(400, """{"ok":false,"error_code":"INVALID_UPLOAD_PART","error_message":"非法的分片会话参数"}""")
        }
        if (contentLength <= 0L || contentLength > io.github.jurybu.catlink.files.ChunkedTransferEngine.MAX_PART_BYTES) {
            return RpcHttpResponse(413, """{"ok":false,"error_code":"PART_TOO_LARGE","error_message":"单个分片大小必须在 1 B ~ 16 MiB 之间"}""")
        }

        val importPartPath = "/api/v1/files/uploads/$uploadId/import-part"
        val routeDecision = bridgeRouter.resolveRoute(
            method = "POST",
            path = importPartPath,
            query = emptyMap(),
            bodyJson = null,
            pinnedMachineHeader = pinnedMachineId,
        )
        when (routeDecision) {
            is BridgeRouteDecision.OfflineTarget,
            is BridgeRouteDecision.NoOnlineBridge,
            is BridgeRouteDecision.InvalidTarget -> {
                return RpcHttpResponse(
                    status = bridgeRouter.httpStatusForDecision(routeDecision),
                    bodyJson = bridgeRouter.buildOfflineEnvelopeJson(routeDecision),
                )
            }
            is BridgeRouteDecision.RouteTo,
            is BridgeRouteDecision.FallbackLegacy -> Unit
        }

        val selectedPeer = (routeDecision as? BridgeRouteDecision.RouteTo)?.peer
        val expectedReceiverPeers = if (selectedPeer != null) {
            bridgeRouter.findOnlinePeersForMachine(selectedPeer.machineId)
                .map { it.peerId }
                .distinct()
                .ifEmpty { listOf(selectedPeer.peerId) }
        } else {
            listOf(gatewayPeerId)
        }

        val isTenantV3 = clusterSecret.isBlank()
        val acquired = try {
            bundleTransferSemaphore.tryAcquire(BUNDLE_SEMAPHORE_ACQUIRE_TIMEOUT_SEC, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw IllegalStateException("等待 5G 分片上传通道时被中断", e)
        }
        if (!acquired) {
            throw IllegalStateException("当前并发分片传输过多，请稍后重试")
        }

        val bundleId = "cp_${System.currentTimeMillis()}_${partIndex}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val tempEncFile = File(tempDir, "catlink_part_${bundleId}.cbin.tmp")
        val dynamicTimeoutMs = maxOf(60_000L, computeBundleTimeoutMs(contentLength))

        try {
            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
            }
            if (!tempDir.exists()) {
                tempDir.mkdirs()
            }
            val baseNonce = ByteArray(12).also { random.nextBytes(it) }
            var tenantFileKeyHex: String? = null
            val stats = if (!isTenantV3) {
                val aeadKey = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, ownerEntity)
                BufferedOutputStream(FileOutputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fos ->
                    CatLinkRelayCrypto.encryptCbinStream(
                        input = input,
                        output = fos,
                        key = aeadKey,
                        bundleId = bundleId,
                        plainTotalBytes = contentLength,
                        chunkPlainSize = CatLinkRelayCrypto.CBIN_DEFAULT_CHUNK_PLAIN_SIZE,
                        baseNonce = baseNonce,
                    )
                }
            } else {
                tenantAuthProvider?.invoke()
                    ?: throw IllegalStateException("无主密钥模式下缺少租户 v3 加密凭据")
                val fileKey = io.github.jurybu.catlink.social.SocialCrypto.randomBytes(32)
                tenantFileKeyHex = io.github.jurybu.catlink.social.SocialCrypto.toHex(fileKey).lowercase(Locale.ROOT)
                val v2Stats = BufferedOutputStream(FileOutputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fos ->
                    io.github.jurybu.catlink.social.SocialCrypto.encryptCbinV2Stream(
                        input = input,
                        output = fos,
                        fileKey32 = fileKey,
                        bundleId = bundleId,
                        plainTotalBytes = contentLength,
                        chunkPlainSize = io.github.jurybu.catlink.social.SocialCrypto.CBIN_V2_DEFAULT_CHUNK_PLAIN_SIZE,
                        baseNonce12 = baseNonce,
                    )
                }
                CbinEncryptStats(
                    totalEncryptedBytes = v2Stats.totalEncryptedBytes,
                    plainSha256 = v2Stats.plainSha256,
                    bundleSha256 = v2Stats.bundleSha256,
                    plainTotalBytes = v2Stats.plainTotalBytes,
                    chunkCount = v2Stats.chunkCount,
                )
            }

            val cleanDeclaredSha = partSha256?.trim()?.lowercase(Locale.ROOT).orEmpty()
            if (cleanDeclaredSha.length == 64 &&
                !CatLinkRelayCrypto.constantTimeHexEquals(stats.plainSha256.lowercase(Locale.ROOT), cleanDeclaredSha)
            ) {
                return RpcHttpResponse(422, """{"ok":false,"error_code":"PART_SHA256_MISMATCH","error_message":"分片本地哈希校验不一致"}""")
            }

            val targetNodeId = currentNodeId
            if (isCancelled?.invoke() == true) {
                throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
            }
            if (!connected.get() || targetNodeId.isBlank()) {
                throw IllegalStateException("云阵列 443 通道在分片加密期间已断开，请重试")
            }

            val initReqId = "pinit_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
            val expectedReceiversJson = JSONArray()
            for (peerId in expectedReceiverPeers) {
                expectedReceiversJson.put(peerId)
            }
            val initObj = JSONObject()
                .put("req_id", initReqId)
                .put("bundle_id", bundleId)
                .put("bundle_sha256", stats.bundleSha256)
                .put("total_bytes", stats.totalEncryptedBytes)
                .put("target_entity", ownerEntity)
                .put("expected_receivers", expectedReceiversJson)
                .put("ttl_sec", DEFAULT_BUNDLE_TTL_SEC)
            if (isTenantV3) {
                initObj.put("namespace", "tenant")
            }

            val initRes = sendBundleOpAndAwait(
                frameType = FRAME_BUNDLE_UPLOAD_INIT,
                reqId = initReqId,
                bundleId = bundleId,
                payloadObj = initObj,
                timeoutMs = BUNDLE_UPLOAD_INIT_TIMEOUT_MS,
                label = "0x20 PART_UPLOAD_INIT",
            )
            val initStatus = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(initRes, "status")
            val wireBudgetBytes = (contentLength * 85L / 100L).coerceAtLeast(if (contentLength > 0L) 1L else 0L)
            when (initStatus) {
                "ALREADY_EXISTS" -> {
                    if (wireBudgetBytes > 0L) {
                        onWireBytesSent?.invoke(wireBudgetBytes)
                    }
                }
                "READY_TO_STREAM" -> {
                    val abortRef = AtomicReference<Throwable?>(null)
                    activeUploadChunkAborts[bundleId] = abortRef
                    try {
                        val chunkBuf = ByteArray(BUNDLE_WIRE_CHUNK_BYTES)
                        var offset = 0L
                        var reportedWirePlain = 0L
                        BufferedInputStream(FileInputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fis ->
                            while (offset < stats.totalEncryptedBytes) {
                                if (isCancelled?.invoke() == true) {
                                    throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
                                }
                                abortRef.get()?.let { throw it }
                                if (!connected.get()) {
                                    throw IllegalStateException("上传分片过程中 5G 连接已断开")
                                }
                                val toRead = minOf(chunkBuf.size.toLong(), stats.totalEncryptedBytes - offset).toInt()
                                val n = fis.read(chunkBuf, 0, toRead)
                                if (n <= 0) {
                                    throw IllegalStateException("读取分片临时密文意外结束 ($offset/${stats.totalEncryptedBytes})")
                                }
                                val hdr = JSONObject()
                                    .put("bundle_id", bundleId)
                                    .put("offset", offset)
                                if (isTenantV3) {
                                    hdr.put("namespace", "tenant")
                                }
                                val hybridPayload = CatLinkRelayCrypto.encodeHybridFramePayload(hdr, chunkBuf, 0, n)
                                sendFrame(FRAME_BUNDLE_CHUNK, hybridPayload)
                                offset += n.toLong()
                                if (onWireBytesSent != null && wireBudgetBytes > 0L) {
                                    val mappedPlain = if (stats.totalEncryptedBytes > 0L) {
                                        (offset * wireBudgetBytes) / stats.totalEncryptedBytes
                                    } else {
                                        wireBudgetBytes
                                    }
                                    val delta = mappedPlain - reportedWirePlain
                                    if (delta > 0L) {
                                        reportedWirePlain = mappedPlain
                                        onWireBytesSent.invoke(delta)
                                    }
                                }
                            }
                        }
                        abortRef.get()?.let { throw it }
                    } finally {
                        activeUploadChunkAborts.remove(bundleId, abortRef)
                    }

                    if (isCancelled?.invoke() == true) {
                        throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
                    }
                    val finReqId = "pfin_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
                    val finObj = JSONObject()
                        .put("req_id", finReqId)
                        .put("bundle_id", bundleId)
                        .put("finish", true)
                    if (isTenantV3) {
                        finObj.put("namespace", "tenant")
                    }
                    val finRes = sendBundleOpAndAwait(
                        frameType = FRAME_BUNDLE_COMPLETE,
                        reqId = finReqId,
                        bundleId = bundleId,
                        payloadObj = finObj,
                        timeoutMs = maxOf(60_000L, dynamicTimeoutMs / 2L),
                        label = "0x22 PART_UPLOAD_COMPLETE",
                    )
                    val finStatus = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(finRes, "status")
                    if (finStatus != "STORED" && finStatus != "ALREADY_EXISTS") {
                        val code = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(finRes, "error_code")
                            .ifBlank { "BUNDLE_FINALIZE_FAILED" }
                        val msg = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(finRes, "error_message")
                            .ifBlank { "云节点校验加密分片失败 ($finStatus)" }
                        throw IllegalStateException("[$code] $msg")
                    }
                }
                else -> {
                    val code = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(initRes, "error_code")
                        .ifBlank { "BUNDLE_INIT_REJECTED" }
                    val msg = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(initRes, "error_message")
                        .ifBlank { "云节点拒绝分片上传 ($initStatus)" }
                    throw IllegalStateException("[$code] $msg")
                }
            }

            try {
                if (tempEncFile.exists()) tempEncFile.delete()
            } catch (_: Exception) {
            }
            if (isCancelled?.invoke() == true) {
                throw io.github.jurybu.catlink.files.ChunkedTransferEngine.CancelledException()
            }

            val importBody = JSONObject()
                .put("part_index", partIndex)
                .put("bundle_id", bundleId)
                .put("preferred_node_id", targetNodeId)
                .put("node_id", targetNodeId)
                .put("total_bytes", stats.totalEncryptedBytes)
                .put("plain_bytes", stats.plainTotalBytes)
                .put("bundle_sha256", stats.bundleSha256)
                .put("sha256", stats.bundleSha256)
                .put("plain_sha256", stats.plainSha256)
            if (isTenantV3) {
                importBody.put("cbin_version", 2)
                importBody.put("file_key_hex", tenantFileKeyHex!!)
                importBody.put("namespace", "tenant")
            }

            val importResp = dispatchRpc(
                method = "POST",
                path = importPartPath,
                query = emptyMap(),
                bodyJson = importBody.toString(),
                timeoutMs = dynamicTimeoutMs,
                pinnedMachineId = selectedPeer?.machineId ?: pinnedMachineId,
            )
            val isHandledResponse = importResp.status in 200..499
            val finalMachine = if (isHandledResponse) {
                importResp.handledByMachine ?: selectedPeer?.machineId
            } else {
                importResp.handledByMachine
            }
            val finalPeer = if (isHandledResponse) {
                importResp.handledByPeerId ?: selectedPeer?.peerId
            } else {
                importResp.handledByPeerId
            }
            return importResp.copy(
                handledByMachine = finalMachine,
                handledByPeerId = finalPeer,
            )
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Relay5G",
                "5G chunk part #$partIndex upload failed (uploadId=$uploadId bytes=$contentLength): ${t.javaClass.simpleName}: ${t.message ?: "error"}"
            )
            throw t
        } finally {
            try {
                if (tempEncFile.exists()) tempEncFile.delete()
            } catch (_: Exception) {
            }
            bundleTransferSemaphore.release()
        }
    }

    /**
     * Routes an idempotent `POST /api/v1/files/:id/export-bundle` RPC across online bridge peers
     * with automatic 404 / `503 SOURCE_MACHINE_OFFLINE` / timeout fallback whenever `pinnedMachineId`
     * is absent, ensuring multi-machine arrays locate files stored on any online host.
     */
    private fun dispatchExportBundleRpcWithFallback(
        fileId: String,
        exportPath: String,
        rpcQuery: Map<String, String>,
        reqBody: JSONObject,
        pinnedMachineId: String?,
        timeoutMs: Long = 120_000L,
        isCancelled: (() -> Boolean)? = null,
    ): RpcHttpResponse {
        if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
            throw IOException("下载已取消")
        }
        val reqConnGen = activeConnectionGen
        val reqNodeKey = currentActiveNodeKey()
        val reqBodyStr = reqBody.toString()

        val routeDecision = bridgeRouter.resolveRoute(
            method = "POST",
            path = exportPath,
            query = rpcQuery,
            bodyJson = reqBodyStr,
            pinnedMachineHeader = pinnedMachineId,
        )
        return when (routeDecision) {
            is BridgeRouteDecision.OfflineTarget,
            is BridgeRouteDecision.NoOnlineBridge,
            is BridgeRouteDecision.InvalidTarget -> RpcHttpResponse(
                status = bridgeRouter.httpStatusForDecision(routeDecision),
                bodyJson = bridgeRouter.buildOfflineEnvelopeJson(routeDecision),
            )
            is BridgeRouteDecision.FallbackLegacy -> {
                val legacyEntity = routeDecision.targetRpcEntity.ifBlank { rpcEntity }
                try {
                    val r = sendSingleRpcAttempt(
                        upperMethod = "POST",
                        path = exportPath,
                        query = rpcQuery,
                        parsedBody = reqBody,
                        targetRpcEntity = legacyEntity,
                        timeoutMs = timeoutMs,
                    )
                    healthTracker.onBusinessSuccess(reqConnGen, reqNodeKey)
                    r
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    if (isTimeoutThrowable(t)) {
                        handleRpcTimeout(
                            connGen = reqConnGen,
                            nodeKey = reqNodeKey,
                            attemptedPeerCount = 1,
                            exhaustedAllOnlinePeers = false,
                            rpcLabel = "POST $exportPath",
                        )
                    }
                    throw t
                }
            }
            is BridgeRouteDecision.RouteTo -> {
                val rawCandidates = ArrayList<OnlineBridgePeer>(1 + routeDecision.fallbackPeers.size)
                rawCandidates.add(routeDecision.peer)
                rawCandidates.addAll(routeDecision.fallbackPeers)
                val seenPeerIds = LinkedHashSet<String>()
                val candidates = rawCandidates.filter { seenPeerIds.add(it.peerId) }
                val allowTimeoutFallback = pinnedMachineId.isNullOrBlank()
                var selectedResp: RpcHttpResponse? = null
                var authoritativeOriginErrResp: RpcHttpResponse? = null
                var lastTimeoutError: Throwable? = null
                var timedOutPeers = 0
                for (idx in candidates.indices) {
                    if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                        throw IOException("下载已取消")
                    }
                    val candidate = candidates[idx]
                    val targetEntity = if (candidate.peerId == routeDecision.peer.peerId) {
                        routeDecision.targetRpcEntity
                    } else {
                        bridgeRouter.rpcEntityForPeer(candidate)
                    }
                    val resp = try {
                        enrichRpcResponseWithPeer(
                            sendSingleRpcAttempt(
                                upperMethod = "POST",
                                path = exportPath,
                                query = rpcQuery,
                                parsedBody = reqBody,
                                targetRpcEntity = targetEntity,
                                timeoutMs = timeoutMs,
                            ),
                            candidate,
                        )
                    } catch (t: Throwable) {
                        if (t is OutOfMemoryError) throw t
                        val timedOut = isTimeoutThrowable(t)
                        if (timedOut) {
                            timedOutPeers += 1
                        }
                        if (allowTimeoutFallback && timedOut) {
                            bridgeRouter.recordTemporaryFailure(candidate.peerId)
                            lastTimeoutError = t
                            if (idx + 1 < candidates.size) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Relay5G",
                                    "export-bundle for $fileId timed out on ${candidate.machineId}, trying fallback peer"
                                )
                                continue
                            }
                        }
                        // If an earlier source machine already returned an authoritative origin error
                        // (e.g. 404 ORIGIN_FILE_MISSING), any non-cancellation fallback peer failure must not mask it.
                        val cancelledNow = isCancelled?.invoke() == true || Thread.currentThread().isInterrupted
                        if (authoritativeOriginErrResp != null && !cancelledNow) {
                            selectedResp = authoritativeOriginErrResp
                            break
                        }
                        if (timedOut) {
                            handleRpcTimeout(
                                connGen = reqConnGen,
                                nodeKey = reqNodeKey,
                                attemptedPeerCount = timedOutPeers,
                                exhaustedAllOnlinePeers = allowTimeoutFallback && timedOutPeers >= candidates.size && candidates.size >= 2,
                                rpcLabel = "POST $exportPath",
                            )
                        }
                        throw t
                    }
                    bridgeRouter.clearTemporaryFailure(candidate.peerId)
                    if (timedOutPeers == 0) {
                        healthTracker.onBusinessSuccess(reqConnGen, reqNodeKey)
                    }
                    val isAuthoritativeOriginErr =
                        io.github.jurybu.catlink.files.AttachmentFileHelpers.isAuthoritativeOriginDownloadError(
                            resp.status,
                            resp.bodyJson,
                        )
                    val isTerminalOriginErr =
                        io.github.jurybu.catlink.files.AttachmentFileHelpers.isTerminalOriginDownloadError(
                            resp.status,
                            resp.bodyJson,
                        )
                    if (isTerminalOriginErr) {
                        // 409 ORIGIN_FILE_MODIFIED / 403 ORIGIN_FILE_FORBIDDEN are authoritative & terminal
                        selectedResp = resp
                        break
                    }
                    val isValid2xxSuccess = resp.status in 200..299 && try {
                        JSONObject(resp.bodyJson).optBoolean("ok", true)
                    } catch (_: Exception) {
                        true
                    }
                    val isRangeRedirect413 = resp.status == 413 &&
                        io.github.jurybu.catlink.files.AttachmentFileHelpers.extractJsonErrorCode(resp.bodyJson)
                            .equals("FILE_TOO_LARGE_USE_RANGE", ignoreCase = true)
                    if (resp.status == 404 && isAuthoritativeOriginErr) {
                        // Keep the authoritative ORIGIN_FILE_MISSING from the source machine while still allowing
                        // fallback peers to succeed if they happen to hold a cached copy.
                        if (authoritativeOriginErrResp == null) {
                            authoritativeOriginErrResp = resp
                        }
                        selectedResp = authoritativeOriginErrResp
                    } else if (authoritativeOriginErrResp != null && !isValid2xxSuccess && !isRangeRedirect413) {
                        // Never overwrite an authoritative origin error with a fallback peer's generic 404/503/413/200-ok:false
                        selectedResp = authoritativeOriginErrResp
                    } else {
                        selectedResp = resp
                    }
                    val isRetryableMiss = resp.status == 404 ||
                        (resp.status == 503 && isSourceMachineOfflineResponse(resp.bodyJson))
                    if (!isRetryableMiss) {
                        break
                    }
                    CatLinkDiagLogger.log(
                        "INFO",
                        "Relay5G",
                        "export-bundle for $fileId returned ${resp.status} from ${candidate.machineId}, checking fallback peers"
                    )
                }
                if (selectedResp == null && lastTimeoutError != null) {
                    throw lastTimeoutError
                }
                selectedResp ?: RpcHttpResponse(
                    status = 503,
                    bodyJson = bridgeRouter.buildOfflineEnvelopeJson(
                        BridgeRouteDecision.NoOnlineBridge(
                            onlineMachines = bridgeRouter.onlineMachines(),
                            onlinePeers = bridgeRouter.onlinePeers(),
                        )
                    ),
                )
            }
        }
    }

    /**
     * Streaming 5G attachment download via /api/v1/files/:id/export-bundle.
     * - Small files/thumbnails (mode=inline) decode directly in memory for <100ms preview.
     * - Large files (mode=bundle) stream via 0x23/0x24 into tempDir, decrypt via CBIN-V1,
     *   immediately emit 0x25 BUNDLE_RELEASE_ACK for zero-residue cloud deletion,
     *   and return a Closeable result whose temp file is deleted upon close().
     */
    fun downloadFileOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String? = null,
        allowChunked413Passthrough: Boolean = false,
        downloadId: String? = null,
        isCancelled: (() -> Boolean)? = null,
        expectedBytesHint: Long = 0L,
    ): DownloadedFileResult {
        if (!connected.get()) {
            throw IllegalStateException("云阵列 443 加密通道尚未就绪")
        }
        if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
            throw IOException("下载已取消")
        }
        NativeDownloadProgressBus.report(downloadId, 0L, expectedBytesHint.coerceAtLeast(0L), "preparing")
        val targetNodeId = currentNodeId
        val isTenantV3 = clusterSecret.isBlank()
        val effectiveReceiverPeer = if (isTenantV3) {
            tenantAuthProvider?.invoke()?.let { "${it.uid}:${it.deviceId}" } ?: peerId
        } else {
            peerId
        }
        val reqBody = CatLinkNativeHelpers.buildExportBundleRequestBody(
            nodeId = targetNodeId,
            receiverPeer = effectiveReceiverPeer,
            query = query,
            inlineMaxBytes = INLINE_MAX_BYTES,
        )
        val rpcQuery = CatLinkNativeHelpers.buildExportBundleRpcQuery(query)
        val exportPath = "/api/v1/files/$fileId/export-bundle"
        val isThumbRequest = query["variant"]?.trim().equals("thumb", ignoreCase = true)
        val exportTimeoutMs = computeExportBundleTimeoutMs(expectedBytesHint, isThumbRequest)
        val rpcResp = dispatchExportBundleRpcWithFallback(
            fileId = fileId,
            exportPath = exportPath,
            rpcQuery = rpcQuery,
            reqBody = reqBody,
            pinnedMachineId = pinnedMachineId,
            timeoutMs = exportTimeoutMs,
            isCancelled = isCancelled,
        )
        if (rpcResp.status !in 200..299) {
            // Auto-switch to zero-copy 8 MiB ranged chunked download when the desktop file exceeds
            // the single-bundle cloud cap (bridge v3.1.9 returns 413 FILE_TOO_LARGE_USE_RANGE).
            val isThumbQuery = query["variant"]?.trim().equals("thumb", ignoreCase = true)
            if (rpcResp.status == 413 && !isThumbQuery) {
                val errCode = try {
                    io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(JSONObject(rpcResp.bodyJson), "error_code")
                } catch (_: Exception) {
                    ""
                }
                if (errCode == "FILE_TOO_LARGE_USE_RANGE") {
                    val lockedMachine = rpcResp.handledByMachine?.trim()?.takeIf { it.isNotEmpty() } ?: pinnedMachineId
                    if (allowChunked413Passthrough) {
                        val errBytes = rpcResp.bodyJson.toByteArray(Charsets.UTF_8)
                        return DownloadedFileResult(
                            status = 413,
                            contentType = "application/json; charset=utf-8",
                            fileName = "",
                            contentLength = errBytes.size.toLong(),
                            errorBodyJson = rpcResp.bodyJson,
                            handledByMachine = lockedMachine,
                        )
                    }
                    return downloadLargeFileChunkedOver5g(
                        fileId = fileId,
                        query = query,
                        tempDir = tempDir,
                        pinnedMachineId = lockedMachine,
                        downloadId = downloadId,
                        isCancelled = isCancelled,
                        expectedBytesHint = expectedBytesHint,
                    )
                }
            }
            val errBytes = rpcResp.bodyJson.toByteArray(Charsets.UTF_8)
            return DownloadedFileResult(
                status = rpcResp.status,
                contentType = "application/json; charset=utf-8",
                fileName = "",
                contentLength = errBytes.size.toLong(),
                errorBodyJson = rpcResp.bodyJson,
            )
        }

        val root = JSONObject(rpcResp.bodyJson)
        if (!root.optBoolean("ok", true)) {
            val errBytes = rpcResp.bodyJson.toByteArray(Charsets.UTF_8)
            return DownloadedFileResult(
                status = if (rpcResp.status in 200..299) 400 else rpcResp.status,
                contentType = "application/json; charset=utf-8",
                fileName = "",
                contentLength = errBytes.size.toLong(),
                errorBodyJson = rpcResp.bodyJson,
            )
        }

        val data = root.optJSONObject("data") ?: root
        val mode = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "mode").lowercase(Locale.ROOT)
        val fileName = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "name")
            .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "filename").ifBlank { "download.bin" } }
        val contentType = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "mime_type")
            .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "mime").ifBlank { "application/octet-stream" } }
        val responseVariant = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "variant")
            .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(root, "variant") }
        val expectedPlainSha256 = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "plain_sha256")
            .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "sha256") }
            .lowercase(Locale.ROOT)

        if (mode == "inline") {
            val dataB64 = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "data_b64")
            val decoded = if (dataB64.isNotEmpty()) Base64.decode(dataB64, Base64.DEFAULT) else ByteArray(0)
            val encoding = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "encoding")
                .ifBlank { "raw" }
                .lowercase(Locale.ROOT)
            val plainBytes = when (encoding) {
                "", "raw", "none", "identity", "base64" -> decoded
                "gzip" -> CatLinkRelayCrypto.gunzipBounded(decoded, maxOutputBytes = MAX_INLINE_DECODED_BYTES)
                "deflate" -> CatLinkRelayCrypto.inflateBounded(decoded, nowrap = false, maxOutputBytes = MAX_INLINE_DECODED_BYTES)
                else -> throw IllegalArgumentException("Unsupported inline encoding: $encoding")
            }
            if (expectedPlainSha256.length == 64) {
                val actual = CatLinkRelayCrypto.sha256Hex(plainBytes)
                if (!CatLinkRelayCrypto.constantTimeHexEquals(actual, expectedPlainSha256)) {
                    throw SecurityException("Inline file plain_sha256 mismatch")
                }
            }
            return DownloadedFileResult(
                status = 200,
                contentType = contentType,
                fileName = fileName,
                contentLength = plainBytes.size.toLong(),
                inlineBytes = plainBytes,
                variant = responseVariant,
            )
        }

        if (mode != "bundle") {
            throw IllegalStateException("Unsupported export-bundle mode: $mode")
        }

        val bundleId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "bundle_id")
        if (bundleId.isEmpty()) {
            throw IllegalStateException("export-bundle 响应缺少 bundle_id")
        }
        val bundleNodeId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "node_id")
        val expectedBundleSha256 = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "bundle_sha256")
            .lowercase(Locale.ROOT)
        val rawCbinVersion = if (data.has("cbin_version") && !data.isNull("cbin_version")) {
            data.optInt("cbin_version", 0)
        } else {
            val fmt = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "format").lowercase(Locale.ROOT)
            if (fmt == "cbin-v2") 2 else if (isTenantV3) 2 else 1
        }
        val fileKeyHex = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "file_key_hex")
            .lowercase(Locale.ROOT)
        val bundleNamespace = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "namespace")
            .lowercase(Locale.ROOT)
        val useCbinV2 = isTenantV3 || rawCbinVersion == 2
        val cbinV2FileKey32: ByteArray? = if (useCbinV2) {
            if (rawCbinVersion != 2) {
                throw SecurityException("CBIN_V2_VERSION_MISMATCH: tenant download requires cbin_version=2 (got $rawCbinVersion)")
            }
            if (!io.github.jurybu.catlink.social.SocialCrypto.isHexExact(fileKeyHex, 32)) {
                throw SecurityException("CBIN_V2_KEY_MISSING: export-bundle response missing valid 64-hex file_key_hex")
            }
            io.github.jurybu.catlink.social.SocialCrypto.fromHexExact(fileKeyHex, 32, "file_key_hex")
        } else {
            null
        }
        val effectiveNamespace = if (isTenantV3 || bundleNamespace == "tenant") "tenant" else null
        val maxAllowedBundleBytes = if (useCbinV2) {
            io.github.jurybu.catlink.social.SocialCrypto.CBIN_V2_MAX_WIRE_BYTES
        } else {
            MAX_CBIN_BUNDLE_BYTES
        }
        val declaredTotalBytes = data.optLong("total_bytes", -1L)
        if (declaredTotalBytes > maxAllowedBundleBytes) {
            throw SecurityException("Bundle total_bytes ($declaredTotalBytes) exceeds ${maxAllowedBundleBytes}B cap")
        }

        val acquired = try {
            bundleTransferSemaphore.tryAcquire(BUNDLE_SEMAPHORE_ACQUIRE_TIMEOUT_SEC, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw IllegalStateException("等待 5G 下载通道时被中断", e)
        }
        if (!acquired) {
            throw IllegalStateException("当前并发大文件传输过多，请稍后重试")
        }

        val suffix = UUID.randomUUID().toString().replace("-", "").take(10)
        val tempEncFile = File(tempDir, "catlink_dl_enc_${suffix}.cbin.tmp")
        val tempPlainFile = File(tempDir, "catlink_dl_plain_${suffix}.bin.tmp")
        var handedOffPlainFile = false

        try {
            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                throw IOException("下载已取消")
            }
            if (!tempDir.exists()) {
                tempDir.mkdirs()
            }
            val decryptToPlain: () -> CbinDecryptStats = {
                if (!useCbinV2) {
                    val aeadKey = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, ownerEntity)
                    BufferedInputStream(FileInputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { encIn ->
                        BufferedOutputStream(FileOutputStream(tempPlainFile), BUNDLE_WIRE_CHUNK_BYTES).use { plainOut ->
                            CatLinkRelayCrypto.decryptCbinStream(
                                input = encIn,
                                output = plainOut,
                                key = aeadKey,
                                bundleId = bundleId,
                                expectedPlainSha256 = expectedPlainSha256.ifBlank { null },
                            )
                        }
                    }
                } else {
                    val v2Dec = BufferedInputStream(FileInputStream(tempEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { encIn ->
                        BufferedOutputStream(FileOutputStream(tempPlainFile), BUNDLE_WIRE_CHUNK_BYTES).use { plainOut ->
                            io.github.jurybu.catlink.social.SocialCrypto.decryptCbinV2Stream(
                                input = encIn,
                                output = plainOut,
                                fileKey32 = cbinV2FileKey32!!,
                                bundleId = bundleId,
                                expectedBundleSha256 = expectedBundleSha256.ifBlank { null },
                                expectedPlainSha256 = expectedPlainSha256.ifBlank { null },
                            )
                        }
                    }
                    CbinDecryptStats(
                        plainTotalBytes = v2Dec.plainTotalBytes,
                        plainSha256 = v2Dec.plainSha256,
                        totalEncryptedBytes = v2Dec.totalEncryptedBytes,
                        chunkCount = v2Dec.chunkCount,
                    )
                }
            }

            val byteProgressReporter: ((Long, Long) -> Unit)? = if (!downloadId.isNullOrBlank()) {
                { got, tot ->
                    val effTot = if (tot > 0L) tot else declaredTotalBytes
                    NativeDownloadProgressBus.report(downloadId, got, effTot, "downloading")
                }
            } else {
                null
            }
            val decryptWithProgress: () -> CbinDecryptStats = {
                NativeDownloadProgressBus.report(downloadId, declaredTotalBytes, declaredTotalBytes, "decrypting")
                decryptToPlain()
            }

            val decStats = if (bundleNodeId.isNotEmpty() && bundleNodeId != currentNodeId) {
                // Cross-cloud-node download via authenticated short-lived TLS socket
                downloadBundleFromRemoteNodeAndDecrypt(
                    targetNodeId = bundleNodeId,
                    bundleId = bundleId,
                    destEncFile = tempEncFile,
                    expectedBundleSha256 = expectedBundleSha256.ifBlank { null },
                    declaredTotalBytes = declaredTotalBytes,
                    idleTimeoutMs = 45_000L,
                    namespace = effectiveNamespace,
                    receiverPeer = effectiveReceiverPeer,
                    maxBundleBytes = maxAllowedBundleBytes,
                    onByteProgress = byteProgressReporter,
                    isCancelled = isCancelled,
                    decryptBlock = decryptWithProgress,
                )
            } else {
                // 1. Stream 0x23/0x24 encrypted chunks to tempEncFile and verify bundle_sha256
                downloadBundleToFile(
                    bundleId = bundleId,
                    destFile = tempEncFile,
                    expectedBundleSha256 = expectedBundleSha256.ifBlank { null },
                    declaredTotalBytes = declaredTotalBytes,
                    idleTimeoutMs = 45_000L,
                    namespace = effectiveNamespace,
                    maxBundleBytes = maxAllowedBundleBytes,
                    onByteProgress = byteProgressReporter,
                    isCancelled = isCancelled,
                )
                // 2. Stream-decrypt CBIN-V1/V2 to tempPlainFile and verify plain_sha256
                val stats = decryptWithProgress()
                // 3. Immediately acknowledge release (0x25) so cloud relay physically deletes encrypted bundle
                sendBundleReleaseAckBestEffort(
                    bundleId = bundleId,
                    namespace = effectiveNamespace,
                    receiverPeer = effectiveReceiverPeer,
                )
                stats
            }

            handedOffPlainFile = true
            return DownloadedFileResult(
                status = 200,
                contentType = contentType,
                fileName = fileName,
                contentLength = decStats.plainTotalBytes,
                tempFile = tempPlainFile,
                variant = responseVariant,
            )
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Relay5G",
                "5G bundle download failed (bundle=$bundleId): ${t.javaClass.simpleName}: ${t.message ?: "error"}"
            )
            throw t
        } finally {
            try {
                if (tempEncFile.exists()) tempEncFile.delete()
            } catch (_: Exception) {
            }
            if (!handedOffPlainFile) {
                try {
                    if (tempPlainFile.exists()) tempPlainFile.delete()
                } catch (_: Exception) {
                }
            }
            bundleTransferSemaphore.release()
        }
    }

    private data class ExportedRangeSliceMeta(
        val fileName: String,
        val mimeType: String,
        val fileTotalBytes: Long,
        val fileSha256: String,
        val handledByMachine: String?,
        val hasMore: Boolean,
        val mode: String,
        val dataObj: JSONObject,
    )

    private fun parseRangeHeaderBounds(rangeHeader: String?, totalLength: Long): Triple<Boolean, Long, Long> {
        // Returns (isSatisfiableRange, start, end). If rangeHeader is absent/ignored -> (false, 0, totalLength-1).
        // Invalid syntax/out-of-range -> (true, -1L, -1L).
        val raw = rangeHeader?.trim().orEmpty()
        if (raw.isEmpty() || !raw.lowercase(Locale.ROOT).startsWith("bytes=")) {
            return Triple(false, 0L, (totalLength - 1L).coerceAtLeast(0L))
        }
        val spec = raw.substring(6).trim()
        if (spec.isEmpty() || spec.contains(',')) {
            return Triple(false, 0L, (totalLength - 1L).coerceAtLeast(0L))
        }
        if (totalLength <= 0L) return Triple(true, -1L, -1L)
        val dashIdx = spec.indexOf('-')
        if (dashIdx < 0) return Triple(true, -1L, -1L)
        val startPart = spec.substring(0, dashIdx).trim()
        val endPart = spec.substring(dashIdx + 1).trim()
        return if (startPart.isEmpty()) {
            val suffix = endPart.toLongOrNull() ?: return Triple(true, -1L, -1L)
            if (suffix <= 0L) return Triple(true, -1L, -1L)
            val start = maxOf(0L, totalLength - suffix)
            Triple(true, start, totalLength - 1L)
        } else {
            val start = startPart.toLongOrNull() ?: return Triple(true, -1L, -1L)
            if (start < 0L || start >= totalLength) return Triple(true, -1L, -1L)
            val end = if (endPart.isEmpty()) {
                totalLength - 1L
            } else {
                val parsedEnd = endPart.toLongOrNull() ?: return Triple(true, -1L, -1L)
                if (parsedEnd < start) return Triple(true, -1L, -1L)
                minOf(parsedEnd, totalLength - 1L)
            }
            Triple(true, start, end)
        }
    }

    private fun computeDownloadRangeChunkBytes(expectedTotalBytes: Long): Long {
        return if (expectedTotalBytes in 1L..(32L * 1024L * 1024L)) {
            4L * 1024L * 1024L
        } else {
            io.github.jurybu.catlink.files.ChunkedTransferEngine.DEFAULT_PART_BYTES
        }
    }

    private fun awaitConnectedForDownloadRetry(maxWaitMs: Long, isCancelled: (() -> Boolean)?): Boolean {
        if (connected.get()) return true
        val deadline = System.currentTimeMillis() + maxWaitMs
        while (System.currentTimeMillis() < deadline) {
            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) return false
            if (connected.get()) return true
            try {
                Thread.sleep(150L)
            } catch (ie: InterruptedException) {
                Thread.currentThread().interrupt()
                return false
            }
        }
        return connected.get()
    }

    private fun fetchAndDecryptRangeSliceToTempFile(
        exportPath: String,
        rpcQuery: Map<String, String>,
        query: Map<String, String>,
        effectiveReceiverPeer: String,
        isTenantV3: Boolean,
        rangeOffset: Long,
        rangeLength: Long,
        inlineMaxBytes: Int,
        lockedMachine: String?,
        tempDir: File,
        tempPlainDest: File,
        sliceTag: String,
        onSliceByteProgress: ((Long, Long) -> Unit)? = null,
        onFileTotalKnown: ((Long) -> Unit)? = null,
        isCancelled: (() -> Boolean)? = null,
    ): Pair<RpcHttpResponse, ExportedRangeSliceMeta?> {
        var lastError: Throwable? = null
        val maxAttempts = 3
        for (attempt in 1..maxAttempts) {
            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                throw IOException("下载已取消")
            }
            if (!connected.get() && !awaitConnectedForDownloadRetry(3_000L, isCancelled)) {
                throw IllegalStateException("分片下载过程中云阵列 443 通道断开")
            }
            val reqBody = CatLinkNativeHelpers.buildExportBundleRequestBody(
                nodeId = currentNodeId,
                receiverPeer = effectiveReceiverPeer,
                query = query,
                inlineMaxBytes = inlineMaxBytes,
            ).apply {
                put("range_offset", rangeOffset)
                put("range_length", rangeLength)
            }

            try {
                val rpcFileId = exportPath.removePrefix("/api/v1/files/").removeSuffix("/export-bundle")
                val sliceTimeoutMs = computeExportBundleTimeoutMs(rangeLength, isThumb = false)
                val rpcResp = dispatchExportBundleRpcWithFallback(
                    fileId = rpcFileId,
                    exportPath = exportPath,
                    rpcQuery = rpcQuery,
                    reqBody = reqBody,
                    pinnedMachineId = lockedMachine,
                    timeoutMs = sliceTimeoutMs,
                    isCancelled = isCancelled,
                )
                if (rpcResp.status !in 200..299) {
                    val isExplicitOffline = rpcResp.status == 503 && isSourceMachineOfflineResponse(rpcResp.bodyJson)
                    val isRetryableHttp = !isExplicitOffline &&
                        (rpcResp.status == 429 || rpcResp.status == 502 || rpcResp.status == 503 || rpcResp.status == 504)
                    if (isRetryableHttp && attempt < maxAttempts) {
                        Thread.sleep(600L * attempt)
                        continue
                    }
                    return rpcResp to null
                }

                val root = JSONObject(rpcResp.bodyJson)
                if (!root.optBoolean("ok", true)) {
                    return rpcResp to null
                }
                val data = root.optJSONObject("data") ?: root
                val nameCandidate = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "name")
                    .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "filename") }
                val mimeCandidate = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "mime_type")
                    .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "mime") }
                val fileTotal = data.optLong("file_total_bytes", -1L)
                if (fileTotal > 0L) {
                    try {
                        onFileTotalKnown?.invoke(fileTotal)
                    } catch (_: Throwable) {
                    }
                }
                val fileSha = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "file_sha256").lowercase(Locale.ROOT)
                val mode = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "mode").lowercase(Locale.ROOT)
                val expectedSliceSha = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "plain_sha256").lowercase(Locale.ROOT)
                val hasMore = data.optBoolean("has_more", false)

                if (mode == "inline") {
                    val b64 = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "data_b64")
                    val raw = if (b64.isNotEmpty()) Base64.decode(b64, Base64.DEFAULT) else ByteArray(0)
                    if (expectedSliceSha.length == 64) {
                        val act = CatLinkRelayCrypto.sha256Hex(raw)
                        if (!CatLinkRelayCrypto.constantTimeHexEquals(act, expectedSliceSha)) {
                            throw SecurityException("Chunked download slice $sliceTag plain_sha256 mismatch")
                        }
                    }
                    if (!tempDir.exists()) tempDir.mkdirs()
                    FileOutputStream(tempPlainDest, false).use { it.write(raw) }
                } else if (mode == "bundle") {
                    val bundleId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "bundle_id")
                    if (bundleId.isEmpty()) throw IllegalStateException("分片导出响应缺少 bundle_id")
                    val bundleNodeId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "node_id")
                    val expectedBundleSha = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "bundle_sha256").lowercase(Locale.ROOT)
                    val rawCbinVersion = if (data.has("cbin_version") && !data.isNull("cbin_version")) {
                        data.optInt("cbin_version", 0)
                    } else {
                        val fmt = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "format").lowercase(Locale.ROOT)
                        if (fmt == "cbin-v2") 2 else if (isTenantV3) 2 else 1
                    }
                    val fileKeyHex = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "file_key_hex").lowercase(Locale.ROOT)
                    val bundleNamespace = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(data, "namespace").lowercase(Locale.ROOT)
                    val useCbinV2 = isTenantV3 || rawCbinVersion == 2
                    val cbinV2Key = if (useCbinV2) {
                        if (rawCbinVersion != 2) {
                            throw SecurityException("CBIN_V2_VERSION_MISMATCH: tenant ranged download requires cbin_version=2 (got $rawCbinVersion)")
                        }
                        if (!io.github.jurybu.catlink.social.SocialCrypto.isHexExact(fileKeyHex, 32)) {
                            throw SecurityException("CBIN_V2_KEY_MISSING: ranged export-bundle response missing valid 64-hex file_key_hex")
                        }
                        io.github.jurybu.catlink.social.SocialCrypto.fromHexExact(fileKeyHex, 32, "file_key_hex")
                    } else {
                        null
                    }
                    val effNs = if (isTenantV3 || bundleNamespace == "tenant") "tenant" else null
                    val maxWire = if (useCbinV2) io.github.jurybu.catlink.social.SocialCrypto.CBIN_V2_MAX_WIRE_BYTES else MAX_CBIN_BUNDLE_BYTES
                    val declaredTotal = data.optLong("total_bytes", -1L)
                    if (declaredTotal > maxWire) {
                        throw SecurityException("Ranged bundle total_bytes ($declaredTotal) exceeds ${maxWire}B cap")
                    }

                    val acquired = try {
                        bundleTransferSemaphore.tryAcquire(BUNDLE_SEMAPHORE_ACQUIRE_TIMEOUT_SEC, TimeUnit.SECONDS)
                    } catch (ie: InterruptedException) {
                        Thread.currentThread().interrupt()
                        throw IllegalStateException("等待 5G 分片下载通道时被中断", ie)
                    }
                    if (!acquired) throw IllegalStateException("当前并发大文件下载过多，请稍后重试")

                    val tempSliceEnc = File(tempDir, "catlink_dl_senc_${sliceTag}_${attempt}.cbin.tmp")
                    try {
                        if (!tempDir.exists()) tempDir.mkdirs()
                        val decryptSlice: () -> CbinDecryptStats = {
                            if (!useCbinV2) {
                                val aeadKey = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, ownerEntity)
                                BufferedInputStream(FileInputStream(tempSliceEnc), BUNDLE_WIRE_CHUNK_BYTES).use { encIn ->
                                    BufferedOutputStream(FileOutputStream(tempPlainDest), BUNDLE_WIRE_CHUNK_BYTES).use { pOut ->
                                        CatLinkRelayCrypto.decryptCbinStream(
                                            input = encIn,
                                            output = pOut,
                                            key = aeadKey,
                                            bundleId = bundleId,
                                            expectedPlainSha256 = expectedSliceSha.ifBlank { null },
                                        )
                                    }
                                }
                            } else {
                                val v2Dec = BufferedInputStream(FileInputStream(tempSliceEnc), BUNDLE_WIRE_CHUNK_BYTES).use { encIn ->
                                    BufferedOutputStream(FileOutputStream(tempPlainDest), BUNDLE_WIRE_CHUNK_BYTES).use { pOut ->
                                        io.github.jurybu.catlink.social.SocialCrypto.decryptCbinV2Stream(
                                            input = encIn,
                                            output = pOut,
                                            fileKey32 = cbinV2Key!!,
                                            bundleId = bundleId,
                                            expectedBundleSha256 = expectedBundleSha.ifBlank { null },
                                            expectedPlainSha256 = expectedSliceSha.ifBlank { null },
                                        )
                                    }
                                }
                                CbinDecryptStats(
                                    plainTotalBytes = v2Dec.plainTotalBytes,
                                    plainSha256 = v2Dec.plainSha256,
                                    totalEncryptedBytes = v2Dec.totalEncryptedBytes,
                                    chunkCount = v2Dec.chunkCount,
                                )
                            }
                        }
                        if (bundleNodeId.isNotEmpty() && bundleNodeId != currentNodeId) {
                            downloadBundleFromRemoteNodeAndDecrypt(
                                targetNodeId = bundleNodeId,
                                bundleId = bundleId,
                                destEncFile = tempSliceEnc,
                                expectedBundleSha256 = expectedBundleSha.ifBlank { null },
                                declaredTotalBytes = declaredTotal,
                                idleTimeoutMs = 45_000L,
                                namespace = effNs,
                                receiverPeer = effectiveReceiverPeer,
                                maxBundleBytes = maxWire,
                                onByteProgress = onSliceByteProgress,
                                isCancelled = isCancelled,
                                decryptBlock = decryptSlice,
                            )
                        } else {
                            downloadBundleToFile(
                                bundleId = bundleId,
                                destFile = tempSliceEnc,
                                expectedBundleSha256 = expectedBundleSha.ifBlank { null },
                                declaredTotalBytes = declaredTotal,
                                idleTimeoutMs = 45_000L,
                                namespace = effNs,
                                maxBundleBytes = maxWire,
                                onByteProgress = onSliceByteProgress,
                                isCancelled = isCancelled,
                            )
                            decryptSlice()
                            sendBundleReleaseAckBestEffort(
                                bundleId = bundleId,
                                namespace = effNs,
                                receiverPeer = effectiveReceiverPeer,
                            )
                        }
                    } finally {
                        try { if (tempSliceEnc.exists()) tempSliceEnc.delete() } catch (_: Exception) {}
                        bundleTransferSemaphore.release()
                    }
                } else {
                    throw IllegalStateException("Unsupported ranged export-bundle mode: $mode")
                }

                return rpcResp to ExportedRangeSliceMeta(
                    fileName = nameCandidate,
                    mimeType = mimeCandidate,
                    fileTotalBytes = fileTotal,
                    fileSha256 = fileSha,
                    handledByMachine = rpcResp.handledByMachine,
                    hasMore = hasMore,
                    mode = mode,
                    dataObj = data,
                )
            } catch (sec: SecurityException) {
                throw sec
            } catch (ie: InterruptedException) {
                Thread.currentThread().interrupt()
                throw IllegalStateException("分片下载被中断", ie)
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                lastError = t
                try { if (tempPlainDest.exists()) tempPlainDest.delete() } catch (_: Exception) {}
                if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                    throw IOException("下载已取消", t)
                }
                val timedOut = isTimeoutThrowable(t)
                // Avoid stacking 3x full timeouts when a pinned machine gateway is already frozen;
                // small slices fail fast on first timeout, larger slices retry at most once.
                val effectiveMaxAttempts = when {
                    timedOut && !lockedMachine.isNullOrBlank() && rangeLength <= 1L * 1024L * 1024L -> 1
                    timedOut -> minOf(maxAttempts, 2)
                    else -> maxAttempts
                }
                if (attempt < effectiveMaxAttempts) {
                    if (!connected.get()) {
                        if (!awaitConnectedForDownloadRetry(3_000L, isCancelled)) {
                            throw t
                        }
                    } else {
                        try {
                            Thread.sleep(700L * attempt)
                        } catch (ie: InterruptedException) {
                            Thread.currentThread().interrupt()
                            throw IllegalStateException("分片下载等待重试时被中断", ie)
                        }
                    }
                    continue
                }
                throw t
            }
        }
        throw lastError ?: IllegalStateException("分片下载失败")
    }

    /**
     * Streams a desktop file over 5G directly to the caller's HTTP [output] using adaptive
     * 4 MiB (<= 32 MiB) / 8 MiB (> 32 MiB) ranged slices, supporting `HEAD`, RFC 7233 `Range`
     * seeking, immediate first-byte headers (preventing 300s read timeouts & 45s single-bundle
     * stalls), bounded <= 16 MiB temp disk usage, cooperative cancellation, and immediate 0x25
     * cloud cleanup per slice.
     */
    fun streamLargeFileChunkedOver5g(
        method: String,
        fileId: String,
        rangeHeader: String?,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        output: java.io.OutputStream,
        downloadId: String? = null,
        expectedTotalBytesHint: Long = 0L,
        isCancelled: (() -> Boolean)? = null,
        writeHeaders: (
            status: Int,
            contentType: String,
            fileName: String,
            contentLength: Long,
            contentRange: String?,
            variant: String,
            errorBodyJson: String?,
        ) -> Unit,
    ) {
        val isTenantV3 = clusterSecret.isBlank()
        val effectiveReceiverPeer = if (isTenantV3) {
            tenantAuthProvider?.invoke()?.let { "${it.uid}:${it.deviceId}" } ?: peerId
        } else {
            peerId
        }
        val exportPath = "/api/v1/files/$fileId/export-bundle"
        val rpcQuery = CatLinkNativeHelpers.buildExportBundleRpcQuery(query)
        val progressHintBytes = expectedTotalBytesHint.coerceAtLeast(0L)
        // Keep authoritative server-reported totalBytes strictly separate from caller hint so
        // legacy bridges (without file_total_bytes) never truncate or double-append slices.
        var totalBytes = -1L
        var rangeChunkBytes = computeDownloadRangeChunkBytes(progressHintBytes)
        val isHead = method.equals("HEAD", ignoreCase = true)
        val hasRangeReq = !rangeHeader.isNullOrBlank() &&
            rangeHeader.trim().lowercase(Locale.ROOT).startsWith("bytes=")
        val suffix = UUID.randomUUID().toString().replace("-", "").take(10)
        val tempSlicePlain = File(tempDir, "catlink_dl_stream_${suffix}.bin.tmp")

        try {
            var lockedMachine = pinnedMachineId
            var resolvedFileName = "download.bin"
            var resolvedMime = "application/octet-stream"

            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                throw IOException("下载已取消")
            }
            if (!isHead) {
                NativeDownloadProgressBus.report(downloadId, 0L, progressHintBytes, "preparing")
            }

            if (isHead || hasRangeReq) {
                // Fast 1-byte inline metadata probe (zero cloud bundle I/O!) so HEAD and Range
                // know exact file_total_bytes immediately before fetching any slice.
                val (probeResp, probeMeta) = fetchAndDecryptRangeSliceToTempFile(
                    exportPath = exportPath,
                    rpcQuery = rpcQuery,
                    query = query,
                    effectiveReceiverPeer = effectiveReceiverPeer,
                    isTenantV3 = isTenantV3,
                    rangeOffset = 0L,
                    rangeLength = 1L,
                    inlineMaxBytes = 4096,
                    lockedMachine = lockedMachine,
                    tempDir = tempDir,
                    tempPlainDest = tempSlicePlain,
                    sliceTag = "${suffix}_probe",
                    isCancelled = isCancelled,
                )
                try { if (tempSlicePlain.exists()) tempSlicePlain.delete() } catch (_: Exception) {}
                if (probeMeta == null) {
                    if (probeResp.status == 400 || probeResp.status == 405 || probeResp.status == 422 || probeResp.status == 501) {
                        throw IllegalStateException("Unsupported ranged export-bundle (HTTP ${probeResp.status})")
                    }
                    val errBytes = probeResp.bodyJson.toByteArray(Charsets.UTF_8)
                    writeHeaders(probeResp.status, "application/json; charset=utf-8", "", errBytes.size.toLong(), null, "", probeResp.bodyJson)
                    return
                }
                if (lockedMachine.isNullOrBlank() && !probeMeta.handledByMachine.isNullOrBlank()) {
                    lockedMachine = probeMeta.handledByMachine
                }
                if (probeMeta.fileName.isNotEmpty()) resolvedFileName = probeMeta.fileName
                if (probeMeta.mimeType.isNotEmpty()) resolvedMime = probeMeta.mimeType
                totalBytes = probeMeta.fileTotalBytes
                if (totalBytes <= 0L) {
                    throw IllegalStateException("分片下载元数据缺少 file_total_bytes")
                }
                if (totalBytes > io.github.jurybu.catlink.files.ChunkedTransferEngine.MAX_SINGLE_FILE_BYTES) {
                    throw SecurityException("文件大小超过 4 GiB 上限")
                }
                rangeChunkBytes = computeDownloadRangeChunkBytes(totalBytes)

                val (isRange, rangeStart, rangeEnd) = parseRangeHeaderBounds(rangeHeader, totalBytes)
                if (isRange && rangeStart < 0L) {
                    writeHeaders(416, "text/plain; charset=utf-8", resolvedFileName, 0L, "bytes */$totalBytes", "", null)
                    output.flush()
                    return
                }

                if (isHead) {
                    if (isRange) {
                        writeHeaders(
                            206,
                            resolvedMime,
                            resolvedFileName,
                            rangeEnd - rangeStart + 1L,
                            "bytes $rangeStart-$rangeEnd/$totalBytes",
                            "",
                            null,
                        )
                    } else {
                        writeHeaders(200, resolvedMime, resolvedFileName, totalBytes, null, "", null)
                    }
                    output.flush()
                    return
                }

                val targetStart = if (isRange) rangeStart else 0L
                val targetEnd = if (isRange) rangeEnd else totalBytes - 1L
                val targetLen = targetEnd - targetStart + 1L
                var cursor = targetStart
                var sliceIdx = 0
                var headersSent = false
                val copyBuf = ByteArray(BUNDLE_WIRE_CHUNK_BYTES)

                while (cursor <= targetEnd) {
                    if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                        throw IOException("下载已取消")
                    }
                    val reqLen = minOf(rangeChunkBytes, targetEnd - cursor + 1L)
                    val doneBeforeSlice = cursor - targetStart
                    val rangeProgressCb: ((Long, Long) -> Unit)? = if (!downloadId.isNullOrBlank()) {
                        { sliceGot, _ ->
                            val curDone = (doneBeforeSlice + minOf(sliceGot, reqLen)).coerceAtMost(targetLen)
                            NativeDownloadProgressBus.report(downloadId, curDone, targetLen, "downloading")
                        }
                    } else {
                        null
                    }
                    val (sliceResp, sliceMeta) = fetchAndDecryptRangeSliceToTempFile(
                        exportPath = exportPath,
                        rpcQuery = rpcQuery,
                        query = query,
                        effectiveReceiverPeer = effectiveReceiverPeer,
                        isTenantV3 = isTenantV3,
                        rangeOffset = cursor,
                        rangeLength = reqLen,
                        inlineMaxBytes = 0,
                        lockedMachine = lockedMachine,
                        tempDir = tempDir,
                        tempPlainDest = tempSlicePlain,
                        sliceTag = "${suffix}_r$sliceIdx",
                        onSliceByteProgress = rangeProgressCb,
                        isCancelled = isCancelled,
                    )
                    if (sliceMeta == null) {
                        if (!headersSent) {
                            val errBytes = sliceResp.bodyJson.toByteArray(Charsets.UTF_8)
                            writeHeaders(sliceResp.status, "application/json; charset=utf-8", "", errBytes.size.toLong(), null, "", sliceResp.bodyJson)
                            return
                        }
                        throw IOException("分片下载中途失败 (HTTP ${sliceResp.status}, offset=$cursor)")
                    }
                    val actualSliceBytes = tempSlicePlain.length()
                    if (actualSliceBytes <= 0L) {
                        throw IOException("分片下载返回空片 (offset=$cursor)")
                    }
                    if (!headersSent) {
                        headersSent = true
                        if (isRange) {
                            writeHeaders(
                                206,
                                resolvedMime,
                                resolvedFileName,
                                targetLen,
                                "bytes $targetStart-$targetEnd/$totalBytes",
                                "",
                                null,
                            )
                        } else {
                            writeHeaders(200, resolvedMime, resolvedFileName, totalBytes, null, "", null)
                        }
                    }
                    var remainingToWrite = minOf(actualSliceBytes, targetEnd - cursor + 1L)
                    FileInputStream(tempSlicePlain).use { sin ->
                        while (remainingToWrite > 0L) {
                            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                                throw IOException("下载已取消")
                            }
                            val n = sin.read(copyBuf, 0, minOf(copyBuf.size.toLong(), remainingToWrite).toInt())
                            if (n < 0) break
                            if (n > 0) {
                                output.write(copyBuf, 0, n)
                                remainingToWrite -= n.toLong()
                            }
                        }
                    }
                    output.flush()
                    try { if (tempSlicePlain.exists()) tempSlicePlain.delete() } catch (_: Exception) {}
                    cursor += actualSliceBytes
                    sliceIdx += 1
                    if (!downloadId.isNullOrBlank()) {
                        val doneNow = (cursor - targetStart).coerceAtMost(targetLen)
                        NativeDownloadProgressBus.report(downloadId, doneNow, targetLen, "downloading")
                    }
                }
                return
            }

            // Full GET without Range: stream directly starting from slice #0 (zero extra probe RTT).
            var nextOffset = 0L
            var sliceIdx = 0
            var headersSent = false
            val copyBuf = ByteArray(BUNDLE_WIRE_CHUNK_BYTES)

            while (true) {
                if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                    throw IOException("下载已取消")
                }
                val reqLen = if (totalBytes > 0L) {
                    minOf(rangeChunkBytes, totalBytes - nextOffset)
                } else {
                    rangeChunkBytes
                }
                if (reqLen <= 0L) break

                val sliceBaseOffset = nextOffset
                val knownTotalRef = java.util.concurrent.atomic.AtomicLong(totalBytes)
                val sliceProgressCb: ((Long, Long) -> Unit)? = if (!downloadId.isNullOrBlank()) {
                    { sliceGot, _ ->
                        // Never fabricate an artificially small total equal to slice 0 length (which
                        // would prematurely latch highestEmittedPct at 94% on unknown-size files).
                        val discoveredTotal = knownTotalRef.get()
                        val effTot = if (discoveredTotal > 0L) discoveredTotal else progressHintBytes
                        val rawGot = sliceBaseOffset + minOf(sliceGot, reqLen)
                        val clampedGot = if (effTot > 0L) rawGot.coerceAtMost(effTot) else rawGot
                        NativeDownloadProgressBus.report(downloadId, clampedGot, effTot, "downloading")
                    }
                } else {
                    null
                }
                val (sliceResp, sliceMeta) = fetchAndDecryptRangeSliceToTempFile(
                    exportPath = exportPath,
                    rpcQuery = rpcQuery,
                    query = query,
                    effectiveReceiverPeer = effectiveReceiverPeer,
                    isTenantV3 = isTenantV3,
                    rangeOffset = nextOffset,
                    rangeLength = reqLen,
                    inlineMaxBytes = 0,
                    lockedMachine = lockedMachine,
                    tempDir = tempDir,
                    tempPlainDest = tempSlicePlain,
                    sliceTag = "${suffix}_g$sliceIdx",
                    onSliceByteProgress = sliceProgressCb,
                    onFileTotalKnown = { known ->
                        if (known > 0L) knownTotalRef.set(known)
                    },
                    isCancelled = isCancelled,
                )
                if (sliceMeta == null) {
                    if (!headersSent) {
                        if (sliceResp.status == 400 || sliceResp.status == 405 || sliceResp.status == 422 || sliceResp.status == 501) {
                            throw IllegalStateException("Unsupported ranged export-bundle (HTTP ${sliceResp.status})")
                        }
                        val errBytes = sliceResp.bodyJson.toByteArray(Charsets.UTF_8)
                        writeHeaders(sliceResp.status, "application/json; charset=utf-8", "", errBytes.size.toLong(), null, "", sliceResp.bodyJson)
                        return
                    }
                    throw IOException("分片下载中途失败 (HTTP ${sliceResp.status}, offset=$nextOffset)")
                }
                if (lockedMachine.isNullOrBlank() && !sliceMeta.handledByMachine.isNullOrBlank()) {
                    lockedMachine = sliceMeta.handledByMachine
                }
                if (sliceMeta.fileName.isNotEmpty()) resolvedFileName = sliceMeta.fileName
                if (sliceMeta.mimeType.isNotEmpty()) resolvedMime = sliceMeta.mimeType
                if (sliceMeta.fileTotalBytes > 0L) {
                    totalBytes = sliceMeta.fileTotalBytes
                    rangeChunkBytes = computeDownloadRangeChunkBytes(totalBytes)
                }
                if (totalBytes > io.github.jurybu.catlink.files.ChunkedTransferEngine.MAX_SINGLE_FILE_BYTES) {
                    throw SecurityException("分片下载大小超过 4 GiB 上限")
                }

                val slicePlainBytes = tempSlicePlain.length()
                if (slicePlainBytes <= 0L) {
                    throw IOException("分片下载返回空片 (offset=$nextOffset)")
                }
                // Legacy gateway fallback guard: if slice #0 lacks authoritative file_total_bytes
                // yet claims has_more=true, abort before headersSent so caller falls back cleanly;
                // if has_more=false, legacy gateway already returned the complete file -> write exact size & finish.
                val legacyWholeResponse = totalBytes <= 0L && !sliceMeta.hasMore && sliceIdx == 0
                if (totalBytes <= 0L && sliceMeta.hasMore && !headersSent) {
                    throw IllegalStateException("分片下载元数据缺少 file_total_bytes")
                }
                if (!headersSent) {
                    headersSent = true
                    val declaredLen = when {
                        totalBytes > 0L -> totalBytes
                        legacyWholeResponse -> slicePlainBytes
                        else -> -1L
                    }
                    writeHeaders(200, resolvedMime, resolvedFileName, declaredLen, null, "", null)
                }
                FileInputStream(tempSlicePlain).use { sin ->
                    while (true) {
                        if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                            throw IOException("下载已取消")
                        }
                        val n = sin.read(copyBuf)
                        if (n < 0) break
                        if (n > 0) {
                            output.write(copyBuf, 0, n)
                        }
                    }
                }
                output.flush()
                try { if (tempSlicePlain.exists()) tempSlicePlain.delete() } catch (_: Exception) {}

                nextOffset += slicePlainBytes
                sliceIdx += 1
                if (!downloadId.isNullOrBlank()) {
                    val effTot = when {
                        totalBytes > 0L -> totalBytes
                        legacyWholeResponse -> slicePlainBytes
                        else -> progressHintBytes
                    }
                    NativeDownloadProgressBus.report(
                        downloadId,
                        if (effTot > 0L) nextOffset.coerceAtMost(effTot) else nextOffset,
                        effTot,
                        "downloading",
                    )
                }
                if (legacyWholeResponse) {
                    break
                }
                val hasMore = sliceMeta.hasMore || (totalBytes > 0L && nextOffset < totalBytes)
                if (!hasMore || (totalBytes > 0L && nextOffset >= totalBytes)) {
                    break
                }
                if (nextOffset > io.github.jurybu.catlink.files.ChunkedTransferEngine.MAX_SINGLE_FILE_BYTES) {
                    throw SecurityException("分片下载累计大小超过 4 GiB 上限")
                }
            }
        } finally {
            try { if (tempSlicePlain.exists()) tempSlicePlain.delete() } catch (_: Exception) {}
        }
    }

    /**
     * Fallback whole-file chunked download into a temp file (used only by direct callers of
     * `downloadFileOver5g` that do not pass an HTTP streaming sink).
     */
    private fun downloadLargeFileChunkedOver5g(
        fileId: String,
        query: Map<String, String>,
        tempDir: File,
        pinnedMachineId: String?,
        downloadId: String? = null,
        isCancelled: (() -> Boolean)? = null,
        expectedBytesHint: Long = 0L,
    ): DownloadedFileResult {
        val isTenantV3 = clusterSecret.isBlank()
        val effectiveReceiverPeer = if (isTenantV3) {
            tenantAuthProvider?.invoke()?.let { "${it.uid}:${it.deviceId}" } ?: peerId
        } else {
            peerId
        }
        val exportPath = "/api/v1/files/$fileId/export-bundle"
        val rpcQuery = CatLinkNativeHelpers.buildExportBundleRpcQuery(query)
        val rangeChunkBytes = io.github.jurybu.catlink.files.ChunkedTransferEngine.DEFAULT_PART_BYTES

        if (!tempDir.exists()) {
            tempDir.mkdirs()
        }
        val suffix = UUID.randomUUID().toString().replace("-", "").take(10)
        val assembledFile = File(tempDir, "catlink_dl_chunked_${suffix}.bin.tmp")
        val tempSlicePlain = File(tempDir, "catlink_dl_splain_${suffix}.bin.tmp")
        var handedOff = false

        try {
            var nextOffset = 0L
            var resolvedFileName = "download.bin"
            var resolvedMime = "application/octet-stream"
            var expectedTotalBytes = -1L
            var expectedFileSha256 = ""
            var lockedMachine = pinnedMachineId
            val wholeDigest = java.security.MessageDigest.getInstance("SHA-256")
            var sliceIdx = 0
            val copyBuf = ByteArray(BUNDLE_WIRE_CHUNK_BYTES)

            FileOutputStream(assembledFile, false).use { assembledOut ->
                while (true) {
                    if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                        throw IOException("下载已取消")
                    }
                    val sliceBaseOffset = nextOffset
                    val knownTotalRef = java.util.concurrent.atomic.AtomicLong(expectedTotalBytes)
                    val sliceProgressCb: ((Long, Long) -> Unit)? = if (!downloadId.isNullOrBlank()) {
                        { sliceGot, _ ->
                            val discoveredTotal = knownTotalRef.get()
                            val effTot = if (discoveredTotal > 0L) discoveredTotal else expectedBytesHint.coerceAtLeast(0L)
                            val rawGot = sliceBaseOffset + minOf(sliceGot, rangeChunkBytes)
                            val clampedGot = if (effTot > 0L) rawGot.coerceAtMost(effTot) else rawGot
                            NativeDownloadProgressBus.report(downloadId, clampedGot, effTot, "downloading")
                        }
                    } else {
                        null
                    }
                    val (sliceResp, sliceMeta) = fetchAndDecryptRangeSliceToTempFile(
                        exportPath = exportPath,
                        rpcQuery = rpcQuery,
                        query = query,
                        effectiveReceiverPeer = effectiveReceiverPeer,
                        isTenantV3 = isTenantV3,
                        rangeOffset = nextOffset,
                        rangeLength = rangeChunkBytes,
                        inlineMaxBytes = 0,
                        lockedMachine = lockedMachine,
                        tempDir = tempDir,
                        tempPlainDest = tempSlicePlain,
                        sliceTag = "${suffix}_f$sliceIdx",
                        onSliceByteProgress = sliceProgressCb,
                        onFileTotalKnown = { known ->
                            if (known > 0L) knownTotalRef.set(known)
                        },
                        isCancelled = isCancelled,
                    )
                    if (sliceMeta == null) {
                        val errBytes = sliceResp.bodyJson.toByteArray(Charsets.UTF_8)
                        return DownloadedFileResult(
                            status = sliceResp.status,
                            contentType = "application/json; charset=utf-8",
                            fileName = "",
                            contentLength = errBytes.size.toLong(),
                            errorBodyJson = sliceResp.bodyJson,
                        )
                    }
                    if (lockedMachine.isNullOrBlank() && !sliceMeta.handledByMachine.isNullOrBlank()) {
                        lockedMachine = sliceMeta.handledByMachine
                    }
                    if (sliceMeta.fileName.isNotEmpty()) resolvedFileName = sliceMeta.fileName
                    if (sliceMeta.mimeType.isNotEmpty()) resolvedMime = sliceMeta.mimeType
                    if (sliceMeta.fileTotalBytes > 0L) expectedTotalBytes = sliceMeta.fileTotalBytes
                    if (sliceMeta.fileSha256.length == 64) expectedFileSha256 = sliceMeta.fileSha256

                    val slicePlainBytes = tempSlicePlain.length()
                    if (slicePlainBytes <= 0L) {
                        throw IllegalStateException("分片下载返回空片 (offset=$nextOffset)")
                    }
                    FileInputStream(tempSlicePlain).use { sin ->
                        while (true) {
                            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                                throw IOException("下载已取消")
                            }
                            val n = sin.read(copyBuf)
                            if (n < 0) break
                            if (n > 0) {
                                assembledOut.write(copyBuf, 0, n)
                                wholeDigest.update(copyBuf, 0, n)
                            }
                        }
                    }
                    try { if (tempSlicePlain.exists()) tempSlicePlain.delete() } catch (_: Exception) {}

                    nextOffset += slicePlainBytes
                    sliceIdx += 1
                    if (!downloadId.isNullOrBlank()) {
                        val effTot = if (expectedTotalBytes > 0L) expectedTotalBytes else expectedBytesHint.coerceAtLeast(0L)
                        NativeDownloadProgressBus.report(
                            downloadId,
                            if (effTot > 0L) nextOffset.coerceAtMost(effTot) else nextOffset,
                            effTot,
                            "downloading",
                        )
                    }
                    val hasMore = sliceMeta.hasMore || (expectedTotalBytes > 0L && nextOffset < expectedTotalBytes)
                    if (!hasMore || (expectedTotalBytes > 0L && nextOffset >= expectedTotalBytes)) {
                        break
                    }
                    if (nextOffset > io.github.jurybu.catlink.files.ChunkedTransferEngine.MAX_SINGLE_FILE_BYTES) {
                        throw SecurityException("分片下载累计大小超过 4 GiB 上限")
                    }
                }
                assembledOut.flush()
            }

            if (expectedTotalBytes > 0L && nextOffset != expectedTotalBytes) {
                throw IOException("分片下载字节数不完整 ($nextOffset/$expectedTotalBytes)")
            }
            if (expectedFileSha256.length == 64) {
                val actualHex = wholeDigest.digest().joinToString("") { String.format(Locale.ROOT, "%02x", it) }
                if (!CatLinkRelayCrypto.constantTimeHexEquals(actualHex, expectedFileSha256)) {
                    throw SecurityException("分片下载整文件 SHA-256 校验失败")
                }
            }

            handedOff = true
            return DownloadedFileResult(
                status = 200,
                contentType = resolvedMime,
                fileName = resolvedFileName,
                contentLength = nextOffset,
                tempFile = assembledFile,
            )
        } finally {
            try { if (tempSlicePlain.exists()) tempSlicePlain.delete() } catch (_: Exception) {}
            if (!handedOff) {
                try { if (assembledFile.exists()) assembledFile.delete() } catch (_: Exception) {}
            }
        }
    }

    private fun computeBundleTimeoutMs(plainBytes: Long): Long {
        val safeBytes = plainBytes.coerceAtLeast(0L)
        if (safeBytes <= 2L * 1024L * 1024L) return 30_000L
        if (safeBytes <= 10L * 1024L * 1024L) return 60_000L
        val steps = safeBytes / (10L * 1024L * 1024L)
        return (90_000L + steps * 30_000L).coerceAtMost(240_000L)
    }

    private fun resolveCandidateEndpointsForNode(targetNodeId: String): List<RelayEndpoint> {
        val exactCached = mutableListOf<RelayEndpoint>()
        val labelExact = mutableListOf<RelayEndpoint>()
        val labelToken = mutableListOf<RelayEndpoint>()
        val hostMatch = mutableListOf<RelayEndpoint>()
        val fallbackOther = mutableListOf<RelayEndpoint>()
        val tokenRegex = Regex(
            "(?:^|[^A-Za-z0-9_-])${Regex.escape(targetNodeId)}(?:$|[^A-Za-z0-9_-])",
            RegexOption.IGNORE_CASE,
        )

        for (ep in activeEndpoints) {
            val cachedId = endpointNodeIds[ep.url]
            if (cachedId != null) {
                if (cachedId == targetNodeId) {
                    exactCached.add(ep)
                }
                continue
            }
            val cfgNodeId = ep.nodeId.trim()
            if (cfgNodeId.isNotEmpty() && cfgNodeId.equals(targetNodeId, ignoreCase = true)) {
                exactCached.add(ep)
                continue
            }
            val lbl = ep.label.trim()
            if (lbl.equals(targetNodeId, ignoreCase = true)) {
                labelExact.add(ep)
                continue
            }
            if (lbl.isNotEmpty() && tokenRegex.containsMatchIn(lbl)) {
                labelToken.add(ep)
                continue
            }
            val uriMatched = try {
                val uri = URI(ep.url)
                val h = uri.host.orEmpty()
                val p = if (uri.port > 0) uri.port else 443
                h.equals(targetNodeId, ignoreCase = true) || "$h:$p".equals(targetNodeId, ignoreCase = true)
            } catch (_: Exception) {
                false
            }
            if (uriMatched) {
                hostMatch.add(ep)
                continue
            }
            if (ep.url != currentEndpointUrl) {
                fallbackOther.add(ep)
            }
        }
        return exactCached + labelExact + labelToken + hostMatch + fallbackOther
    }

    private fun downloadBundleFromRemoteNodeAndDecrypt(
        targetNodeId: String,
        bundleId: String,
        destEncFile: File,
        expectedBundleSha256: String?,
        declaredTotalBytes: Long,
        idleTimeoutMs: Long,
        namespace: String? = null,
        receiverPeer: String = peerId,
        maxBundleBytes: Long = MAX_CBIN_BUNDLE_BYTES,
        onByteProgress: ((Long, Long) -> Unit)? = null,
        isCancelled: (() -> Boolean)? = null,
        decryptBlock: () -> CbinDecryptStats,
    ): CbinDecryptStats {
        if (declaredTotalBytes > maxBundleBytes) {
            throw SecurityException("Bundle total_bytes ($declaredTotalBytes) exceeds ${maxBundleBytes}B cap")
        }
        val candidates = resolveCandidateEndpointsForNode(targetNodeId)
        if (candidates.isEmpty()) {
            throw IllegalStateException("未找到云节点 $targetNodeId 对应的配置端点")
        }

        var lastError: Throwable? = null
        for (ep in candidates) {
            if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                throw IOException("下载已取消")
            }
            var tempSock: SSLSocket? = null
            try {
                val uri = URI(ep.url)
                val host = uri.host ?: throw IllegalArgumentException("Invalid endpoint host: ${ep.url}")
                val port = if (uri.port > 0) uri.port else 443
                tempSock = openPinnedSocket(ep, host, port)
                val input = DataInputStream(BufferedInputStream(tempSock.inputStream, BUNDLE_WIRE_CHUNK_BYTES))
                val output = tempSock.outputStream

                val negotiatedNodeId = performClientAuthHandshake(
                    input = input,
                    output = output,
                    ep = ep,
                    host = host,
                    port = port,
                    subscribedEntities = emptyList(),
                    isPrimaryConnection = false,
                ).negotiatedNodeId
                if (negotiatedNodeId.isNotEmpty()) {
                    endpointNodeIds[ep.url] = negotiatedNodeId
                }
                if (negotiatedNodeId.isNotEmpty() && negotiatedNodeId != targetNodeId) {
                    lastError = IllegalStateException("端点 ${ep.label.ifBlank { ep.url }} 属于节点 $negotiatedNodeId，非目标节点 $targetNodeId")
                    continue
                }

                tempSock.soTimeout = idleTimeoutMs.toInt().coerceAtLeast(15_000)
                val reqId = "bdl_x_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
                val reqObj = JSONObject()
                    .put("req_id", reqId)
                    .put("bundle_id", bundleId)
                    .put("offset", 0L)
                if (!namespace.isNullOrBlank()) {
                    reqObj.put("namespace", namespace)
                }
                writeFrameDirect(output, FRAME_BUNDLE_DOWNLOAD_REQ, reqObj.toString().toByteArray(Charsets.UTF_8))

                val digest = MessageDigest.getInstance("SHA-256")
                var expectedOffset = 0L
                var knownTotalBytes = declaredTotalBytes
                var lastProgressEmitMs = 0L

                BufferedOutputStream(FileOutputStream(destEncFile), BUNDLE_WIRE_CHUNK_BYTES).use { fos ->
                    while (true) {
                        if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                            throw IOException("下载已取消")
                        }
                        val (fType, fPayload) = readFrame(input)
                        when (fType) {
                            FRAME_PING -> {
                                try {
                                    val ping = JSONObject(String(fPayload, Charsets.UTF_8))
                                    val pong = JSONObject()
                                        .put("seq", ping.optLong("seq", 0L))
                                        .put("client_ts_ms", ping.optLong("client_ts_ms", 0L))
                                        .put("server_ts_ms", System.currentTimeMillis())
                                        .put("node_state", "ACTIVE")
                                        .put("free_bytes", 0L)
                                    writeFrameDirect(output, FRAME_PONG, pong.toString().toByteArray(Charsets.UTF_8))
                                } catch (_: Exception) {
                                }
                            }
                            FRAME_PONG -> {
                                // ignore heartbeat ack
                            }
                            FRAME_ERROR_FRAME -> {
                                val errObj = JSONObject(String(fPayload, Charsets.UTF_8))
                                val code = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(errObj, "code")
                                    .ifBlank { "REMOTE_ERROR" }
                                val message = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(errObj, "message")
                                    .ifBlank { "Cloud relay error" }
                                throw IllegalStateException("[$code] $message")
                            }
                            FRAME_BUNDLE_DOWNLOAD_RES -> {
                                val decoded = CatLinkRelayCrypto.decodeHybridFramePayload(fPayload)
                                val hdr = decoded.header
                                val respReqId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(hdr, "req_id")
                                val respBundleId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(hdr, "bundle_id")
                                if (respReqId.isNotEmpty() && respReqId != reqId) continue
                                if (respBundleId.isNotEmpty() && respBundleId != bundleId) continue

                                val chunkOffset = hdr.optLong("offset", -1L)
                                if (chunkOffset != expectedOffset) {
                                    throw IllegalStateException(
                                        "跨节点分片偏移错位: expected=$expectedOffset got=$chunkOffset"
                                    )
                                }
                                val frameTotal = hdr.optLong("total_bytes", -1L)
                                if (frameTotal > maxBundleBytes) {
                                    throw SecurityException("跨节点分片包大小 ($frameTotal) 超过 ${maxBundleBytes}B 上限")
                                }
                                if (frameTotal >= 0L) {
                                    knownTotalBytes = frameTotal
                                }
                                val nextOffset = expectedOffset + decoded.data.size.toLong()
                                if (nextOffset > maxBundleBytes) {
                                    throw SecurityException("跨节点分片流累计长度 ($nextOffset) 超过 ${maxBundleBytes}B 上限")
                                }
                                if (decoded.data.isNotEmpty()) {
                                    fos.write(decoded.data)
                                    digest.update(decoded.data)
                                    expectedOffset = nextOffset
                                    if (onByteProgress != null) {
                                        val nowMs = System.currentTimeMillis()
                                        if (nowMs - lastProgressEmitMs >= 120L || (knownTotalBytes > 0L && expectedOffset >= knownTotalBytes)) {
                                            lastProgressEmitMs = nowMs
                                            onByteProgress.invoke(expectedOffset, knownTotalBytes)
                                        }
                                    }
                                }
                                val isDone = hdr.optBoolean("eof", false) ||
                                    hdr.optBoolean("done", false) ||
                                    (knownTotalBytes >= 0L && expectedOffset >= knownTotalBytes)
                                if (isDone) {
                                    if (knownTotalBytes >= 0L && expectedOffset != knownTotalBytes) {
                                        throw IllegalStateException(
                                            "跨节点下载分片包长度不符: received=$expectedOffset expected=$knownTotalBytes"
                                        )
                                    }
                                    break
                                }
                            }
                        }
                    }
                    fos.flush()
                }

                if (expectedBundleSha256 != null && expectedBundleSha256.length == 64) {
                    val actualSha = CatLinkRelayCrypto.toHex(digest.digest())
                    if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha, expectedBundleSha256)) {
                        throw SecurityException("Bundle SHA-256 mismatch: expected=$expectedBundleSha256 actual=$actualSha")
                    }
                }

                val decStats = decryptBlock()

                try {
                    val ackObj = JSONObject()
                        .put("bundle_id", bundleId)
                        .put("receiver_peer", receiverPeer)
                    if (!namespace.isNullOrBlank()) {
                        ackObj.put("namespace", namespace)
                    }
                    writeFrameDirect(output, FRAME_BUNDLE_RELEASE_ACK, ackObj.toString().toByteArray(Charsets.UTF_8))
                } catch (_: Exception) {
                }

                return decStats
            } catch (e: Exception) {
                lastError = e
                // If we already matched the right node and hit a security/protocol/storage error, fail fast
                val knownId = endpointNodeIds[ep.url]
                if (knownId != null && knownId == targetNodeId) {
                    throw e
                }
            } finally {
                try {
                    tempSock?.close()
                } catch (_: Exception) {
                }
            }
        }
        throw IllegalStateException(
            "跨云节点 $targetNodeId 下载分片包失败: ${lastError?.message ?: "无可用目标节点"}",
            lastError,
        )
    }

    private fun downloadBundleToFile(
        bundleId: String,
        destFile: File,
        expectedBundleSha256: String?,
        declaredTotalBytes: Long,
        idleTimeoutMs: Long,
        namespace: String? = null,
        maxBundleBytes: Long = MAX_CBIN_BUNDLE_BYTES,
        onByteProgress: ((Long, Long) -> Unit)? = null,
        isCancelled: (() -> Boolean)? = null,
    ) {
        if (declaredTotalBytes > maxBundleBytes) {
            throw SecurityException("Bundle total_bytes ($declaredTotalBytes) exceeds ${maxBundleBytes}B cap")
        }
        val reqConnGen = activeConnectionGen
        val reqNodeKey = currentActiveNodeKey()
        val reqId = "bdl_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
        val session = BundleDownloadSession(reqId = reqId, bundleId = bundleId)
        pendingDownloads[reqId] = session

        try {
            val reqObj = JSONObject()
                .put("req_id", reqId)
                .put("bundle_id", bundleId)
                .put("offset", 0L)
            if (!namespace.isNullOrBlank()) {
                reqObj.put("namespace", namespace)
            }
            sendFrame(FRAME_BUNDLE_DOWNLOAD_REQ, reqObj.toString().toByteArray(Charsets.UTF_8))

            val digest = MessageDigest.getInstance("SHA-256")
            var expectedOffset = 0L
            var knownTotalBytes = declaredTotalBytes
            var lastProgressEmitMs = 0L

            BufferedOutputStream(FileOutputStream(destFile), BUNDLE_WIRE_CHUNK_BYTES).use { fos ->
                var lastDataAtMs = System.currentTimeMillis()
                while (true) {
                    if (isCancelled?.invoke() == true || Thread.currentThread().isInterrupted) {
                        throw IOException("下载已取消")
                    }
                    val elapsedIdle = System.currentTimeMillis() - lastDataAtMs
                    val remainingIdle = idleTimeoutMs - elapsedIdle
                    if (remainingIdle <= 0L) {
                        throw TimeoutException("下载分片包 $bundleId 超过 ${idleTimeoutMs}ms 无数据")
                    }
                    val pollMs = minOf(500L, remainingIdle)
                    val event = session.queue.poll(pollMs, TimeUnit.MILLISECONDS) ?: continue
                    lastDataAtMs = System.currentTimeMillis()
                    when (event) {
                        is DownloadChunkEvent.Failure -> throw event.error
                        is DownloadChunkEvent.Chunk -> {
                            val hdr = event.header
                            val chunkOffset = hdr.optLong("offset", -1L)
                            if (chunkOffset != expectedOffset) {
                                throw IllegalStateException(
                                    "分片偏移错位: expected=$expectedOffset got=$chunkOffset"
                                )
                            }
                            val frameTotal = hdr.optLong("total_bytes", -1L)
                            if (frameTotal > maxBundleBytes) {
                                throw SecurityException(
                                    "下载分片包大小 ($frameTotal) 超过 ${maxBundleBytes}B 上限"
                                )
                            }
                            if (frameTotal >= 0L) {
                                knownTotalBytes = frameTotal
                            }
                            val nextOffset = expectedOffset + event.data.size.toLong()
                            if (nextOffset > maxBundleBytes) {
                                throw SecurityException(
                                    "下载分片流累计长度 ($nextOffset) 超过 ${maxBundleBytes}B 上限"
                                )
                            }
                            if (event.data.isNotEmpty()) {
                                fos.write(event.data)
                                digest.update(event.data)
                                expectedOffset = nextOffset
                                if (onByteProgress != null) {
                                    val nowMs = System.currentTimeMillis()
                                    if (nowMs - lastProgressEmitMs >= 120L || (knownTotalBytes > 0L && expectedOffset >= knownTotalBytes)) {
                                        lastProgressEmitMs = nowMs
                                        onByteProgress.invoke(expectedOffset, knownTotalBytes)
                                    }
                                }
                            }
                            val isDone = hdr.optBoolean("eof", false) ||
                                hdr.optBoolean("done", false) ||
                                (knownTotalBytes >= 0L && expectedOffset >= knownTotalBytes)
                            if (isDone) {
                                if (knownTotalBytes >= 0L && expectedOffset != knownTotalBytes) {
                                    throw IllegalStateException(
                                        "下载分片包长度不符: received=$expectedOffset expected=$knownTotalBytes"
                                    )
                                }
                                break
                            }
                        }
                    }
                }
                fos.flush()
            }

            if (expectedBundleSha256 != null && expectedBundleSha256.length == 64) {
                val actualSha = CatLinkRelayCrypto.toHex(digest.digest())
                if (!CatLinkRelayCrypto.constantTimeHexEquals(actualSha, expectedBundleSha256)) {
                    throw SecurityException("Bundle SHA-256 mismatch: expected=$expectedBundleSha256 actual=$actualSha")
                }
            }
            healthTracker.onCloudDirectFrameSuccess(reqConnGen, reqNodeKey)
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            if (isTimeoutThrowable(t)) {
                handleCloudDirectFrameTimeout(reqConnGen, reqNodeKey, "0x23 BUNDLE_DOWNLOAD")
            }
            throw t
        } finally {
            session.close()
            pendingDownloads.remove(reqId, session)
        }
    }

    private fun sendBundleReleaseAckBestEffort(
        bundleId: String,
        namespace: String? = null,
        receiverPeer: String = peerId,
    ) {
        try {
            if (!connected.get()) return
            val ackObj = JSONObject()
                .put("bundle_id", bundleId)
                .put("receiver_peer", receiverPeer)
            if (!namespace.isNullOrBlank()) {
                ackObj.put("namespace", namespace)
            }
            sendFrame(FRAME_BUNDLE_RELEASE_ACK, ackObj.toString().toByteArray(Charsets.UTF_8))
        } catch (_: Exception) {
        }
    }

    private fun sendBundleOpAndAwait(
        frameType: Int,
        reqId: String,
        bundleId: String,
        payloadObj: JSONObject,
        timeoutMs: Long,
        label: String,
    ): JSONObject {
        val reqConnGen = activeConnectionGen
        val reqNodeKey = currentActiveNodeKey()
        val future = CompletableFuture<JSONObject>()
        pendingBundleOps[reqId] = future
        pendingBundleOpsByBundleId[bundleId] = future
        try {
            sendFrame(frameType, payloadObj.toString().toByteArray(Charsets.UTF_8))
            val res = awaitFuture(future, timeoutMs, label)
            healthTracker.onCloudDirectFrameSuccess(reqConnGen, reqNodeKey)
            return res
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            if (isTimeoutThrowable(t)) {
                handleCloudDirectFrameTimeout(reqConnGen, reqNodeKey, label)
            }
            throw t
        } finally {
            pendingBundleOps.remove(reqId, future)
            pendingBundleOpsByBundleId.remove(bundleId, future)
        }
    }

    private fun <T> awaitFuture(future: CompletableFuture<T>, timeoutMs: Long, label: String): T {
        return try {
            future.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (e: ExecutionException) {
            val cause = e.cause
            when (cause) {
                is Exception -> throw cause
                is Error -> throw cause
                else -> throw IllegalStateException("$label failed", e)
            }
        } catch (e: TimeoutException) {
            throw IllegalStateException("$label 超时 (${timeoutMs}ms)", e)
        }
    }

    private fun maybeUpdateGatewayPeerIdFromStatus(bodyJson: String) {
        try {
            val root = JSONObject(bodyJson)
            val data = root.optJSONObject("data") ?: root
            val peer = data.optString("peer_id", "").trim()
            if (peer.isNotEmpty() && peer != peerId) {
                gatewayPeerId = peer
            }
        } catch (_: Exception) {
        }
    }

    private data class HandshakeOutcome(
        val negotiatedNodeId: String,
        val presenceResult: PresenceApplyResult? = null,
        val authManifest: JSONObject? = null,
        val authDomainTopology: JSONObject? = null,
        val authPublicTopology: JSONObject? = null,
    )

    private fun performClientAuthHandshake(
        input: DataInputStream,
        output: OutputStream,
        ep: RelayEndpoint,
        host: String,
        port: Int,
        subscribedEntities: List<String>,
        useWriteLock: Boolean = false,
        isPrimaryConnection: Boolean = false,
        connectionGen: Long = 0L,
    ): HandshakeOutcome {
        if (clusterSecret.isBlank()) {
            return performTenantV3AuthHandshake(
                input = input,
                output = output,
                ep = ep,
                host = host,
                port = port,
                subscribedEntities = subscribedEntities,
                useWriteLock = useWriteLock,
                isPrimaryConnection = isPrimaryConnection,
                connectionGen = connectionGen,
            )
        }
        // 1. Send CRLY\x01 preface
        if (useWriteLock) {
            synchronized(writeLock) {
                output.write(CatLinkRelayCrypto.WIRE_PREFACE)
                output.flush()
            }
        } else {
            output.write(CatLinkRelayCrypto.WIRE_PREFACE)
            output.flush()
        }

        // 2. Read 0x01 SERVER_HELLO
        val (helloType, helloBytes) = readFrame(input)
        if (helloType != FRAME_SERVER_HELLO) throw IllegalStateException("Expected SERVER_HELLO, got $helloType")
        val hello = JSONObject(String(helloBytes, Charsets.UTF_8))
        val challenge = hello.getString("challenge")
        val helloNodeId = hello.optString("node_id", "").trim()

        // 3. Send 0x02 CLIENT_AUTH (exact fields matching relay-server protocol.rs ClientAuth)
        val ts = System.currentTimeMillis()
        val role = "owner_app"
        val hmac = CatLinkRelayCrypto.computeAuthHmac(
            clusterSecret = clusterSecret,
            challenge = challenge,
            peerId = peerId,
            machineId = machineId,
            role = role,
            timestampMs = ts,
        )
        val subArr = JSONArray()
        for (entity in subscribedEntities) {
            subArr.put(entity)
        }
        val authObj = JSONObject()
            .put("protocol", PROTOCOL_VERSION)
            .put("peer_id", peerId)
            .put("machine_id", machineId)
            .put("role", role)
            .put("timestamp_ms", ts)
            .put("hmac", hmac)
            .put("subscribed_entities", subArr)
            .put("known_epoch", 0)
        val authPayload = authObj.toString().toByteArray(Charsets.UTF_8)
        if (useWriteLock) {
            sendFrame(FRAME_CLIENT_AUTH, authPayload)
        } else {
            writeFrameDirect(output, FRAME_CLIENT_AUTH, authPayload)
        }

        // 4. Read 0x03 AUTH_OK
        val (okType, okBytes) = readFrame(input)
        if (okType != FRAME_AUTH_OK) {
            CatLinkDiagLogger.log("ERROR", "Relay5G", "Handshake rejected on ${ep.label.ifBlank { "node" }} (frame=$okType)")
            throw SecurityException("Auth rejected (frame=$okType): ${String(okBytes, Charsets.UTF_8)}")
        }
        val authOk = JSONObject(String(okBytes, Charsets.UTF_8))
        if (!authOk.optBoolean("ok", true)) {
            CatLinkDiagLogger.log("ERROR", "Relay5G", "Handshake auth ok=false on ${ep.label.ifBlank { "node" }}")
            throw SecurityException("Auth rejected: $authOk")
        }
        val presenceResult = if (isPrimaryConnection) {
            bridgeRouter.applyAuthOk(connectionGen, hello, authOk)
        } else {
            null
        }
        val authNodeId = authOk.optString("node_id", "").trim()
        val resolvedNodeId = authNodeId
            .ifBlank { helloNodeId }
            .ifBlank { ep.label.trim() }
            .ifBlank { "$host:$port" }
        val authManifest = if (isPrimaryConnection) authOk.optJSONObject("manifest") else null
        return HandshakeOutcome(
            negotiatedNodeId = resolvedNodeId,
            presenceResult = presenceResult,
            authManifest = authManifest,
        )
    }

    private fun performTenantV3AuthHandshake(
        input: DataInputStream,
        output: OutputStream,
        ep: RelayEndpoint,
        host: String,
        port: Int,
        subscribedEntities: List<String>,
        useWriteLock: Boolean,
        isPrimaryConnection: Boolean = false,
        connectionGen: Long = 0L,
    ): HandshakeOutcome {
        val tenantAuth = tenantAuthProvider?.invoke()
            ?: throw SecurityException("Missing cluster_secret and secretless tenant v3 credentials")
        if (useWriteLock) {
            synchronized(writeLock) {
                output.write(io.github.jurybu.catlink.social.SocialCrypto.WIRE_PREFACE_V2)
                output.flush()
            }
        } else {
            output.write(io.github.jurybu.catlink.social.SocialCrypto.WIRE_PREFACE_V2)
            output.flush()
        }

        val (helloType, helloBytes) = readFrame(input)
        if (helloType != FRAME_SERVER_HELLO) {
            throw IllegalStateException("Expected SERVER_HELLO (v2/v3), got $helloType")
        }
        val hello = JSONObject(String(helloBytes, Charsets.UTF_8))
        val challenge = hello.getString("challenge")
        val helloNodeId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(hello, "node_id")
            .ifBlank { ep.nodeId.trim() }
        val effectiveDomainId = tenantAuth.domainId.trim()
            .ifBlank { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(hello, "domain_id") }
        if (effectiveDomainId.isEmpty()) {
            throw SecurityException("Cloud node did not advertise domain_id for tenant_ed25519_v3 handshake")
        }
        val passOrGrantId = when {
            !tenantAuth.accessPassUri.isNullOrBlank() -> try {
                io.github.jurybu.catlink.social.LogicalArrayCodec.decodeArrayAccessPassA1(tenantAuth.accessPassUri).passId
            } catch (_: Throwable) {
                ""
            }
            tenantAuth.tenantGrantCertJson != null ->
                io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(tenantAuth.tenantGrantCertJson, "grant_id")
            else -> ""
        }
        val enrollSha = tenantAuth.deviceEnrollToken?.trim()?.takeIf { it.isNotEmpty() }?.let {
            CatLinkRelayCrypto.sha256Hex(it.toByteArray(Charsets.UTF_8))
        }.orEmpty()
        val ts = System.currentTimeMillis()
        val deviceSigHex = io.github.jurybu.catlink.social.LogicalArrayCodec.signAuthV3(
            deviceEd25519Seed32 = tenantAuth.deviceEd25519Seed32,
            params = io.github.jurybu.catlink.social.AuthV3SignParams(
                challenge = challenge,
                nodeId = helloNodeId,
                certSha256 = ConnectionConfig.normalizeSha256(ep.certSha256),
                domainId = effectiveDomainId,
                uid = tenantAuth.uid,
                deviceId = tenantAuth.deviceId,
                authMode = "tenant_ed25519_v3",
                passOrGrantId = passOrGrantId,
                enrollTokenSha256 = enrollSha,
                timestampMs = ts,
            ),
        )
        val subArr = JSONArray().apply { subscribedEntities.forEach { put(it) } }
        val authObj = JSONObject()
            .put("protocol", io.github.jurybu.catlink.social.SocialCrypto.PROTOCOL_VERSION_V2)
            .put("auth_mode", "tenant_ed25519_v3")
            .put("auth_sig_version", 3)
            .put("domain_id", effectiveDomainId)
            .put("peer_id", "${tenantAuth.uid}:${tenantAuth.deviceId}")
            .put("machine_id", machineId)
            .put("role", "tenant_device")
            .put("timestamp_ms", ts)
            .put("device_cert", tenantAuth.deviceCert.toJson())
            .put("device_sig_hex", deviceSigHex)
            .put("subscribed_entities", subArr)
            .put("auto_subscribe_authorized", true)
            .put("known_epoch", 0)
        if (tenantAuth.tenantGrantCertJson != null) {
            authObj.put("tenant_grant_cert", tenantAuth.tenantGrantCertJson)
        }
        if (!tenantAuth.accessPassUri.isNullOrBlank()) {
            authObj.put("access_pass_a1", tenantAuth.accessPassUri)
        }
        if (tenantAuth.operatorDelegationCertJson != null) {
            authObj.put("operator_delegation_cert", tenantAuth.operatorDelegationCertJson)
        }
        if (!tenantAuth.deviceEnrollToken.isNullOrBlank()) {
            authObj.put("device_enroll_token", tenantAuth.deviceEnrollToken)
        }
        val authPayload = authObj.toString().toByteArray(Charsets.UTF_8)
        if (useWriteLock) {
            sendFrame(FRAME_CLIENT_AUTH, authPayload)
        } else {
            writeFrameDirect(output, FRAME_CLIENT_AUTH, authPayload)
        }

        val (okType, okBytes) = readFrame(input)
        if (okType != FRAME_AUTH_OK) {
            throw SecurityException("Tenant v3 auth rejected (frame=$okType): ${String(okBytes, Charsets.UTF_8)}")
        }
        val rawAuthOk = String(okBytes, Charsets.UTF_8)
        val authOk = if (rawAuthOk.contains("\"domain_context\"")) {
            io.github.jurybu.catlink.social.LogicalArrayCodec.parseStrictJsonObject(
                rawAuthOk,
                io.github.jurybu.catlink.social.LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 3,
            )
        } else {
            JSONObject(rawAuthOk)
        }
        if (!authOk.optBoolean("ok", true)) {
            throw SecurityException("Tenant v3 auth rejected: $authOk")
        }
        if (isPrimaryConnection) {
            negotiatedDomainId = effectiveDomainId
        }
        val presenceResult = if (isPrimaryConnection) {
            bridgeRouter.applyAuthOk(connectionGen, hello, authOk)
        } else {
            null
        }
        val authNodeId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(authOk, "node_id")
        val resolvedNodeId = authNodeId
            .ifBlank { helloNodeId }
            .ifBlank { ep.label.trim() }
            .ifBlank { "$host:$port" }
        val authDomainTopo = if (isPrimaryConnection) {
            authOk.optJSONObject("domain_context")?.optJSONObject("domain_topology")
        } else {
            null
        }
        val authPubTopo = if (isPrimaryConnection) authOk.optJSONObject("public_topology") else null
        return HandshakeOutcome(
            negotiatedNodeId = resolvedNodeId,
            presenceResult = presenceResult,
            authDomainTopology = authDomainTopo,
            authPublicTopology = authPubTopo,
        )
    }

    private fun refreshGatewayPeerIdAsync() {
        if (!running.get() || !connected.get()) return
        if (!statusProbeInFlight.compareAndSet(false, true)) return
        Thread({
            try {
                if (running.get() && connected.get()) {
                    dispatchRpc("GET", "/api/v1/status", emptyMap(), null, timeoutMs = 6_000L)
                }
            } catch (_: Exception) {
            } finally {
                statusProbeInFlight.set(false)
            }
        }, "catlink-5g-status-probe").apply {
            isDaemon = true
        }.start()
    }

    private fun connectAndReadLoop() {
        ioThreadRef.set(Thread.currentThread())
        var backoffMs = INITIAL_BACKOFF_MS
        try {
            while (running.get()) {
                if (reconnectRequested.compareAndSet(true, false)) {
                    backoffMs = INITIAL_BACKOFF_MS
                }
                // Clear any stale interrupt flag left by forceReconnect before opening a fresh socket
                if (running.get()) {
                    Thread.interrupted()
                }
                val (epsSnapshot, epIdx) = snapshotEndpointsAndCurrent()
                if (epsSnapshot.isEmpty()) {
                    try {
                        Thread.sleep(2_000L)
                    } catch (_: InterruptedException) {
                        if (!running.get()) break
                    }
                    continue
                }
                val currentEp = epsSnapshot[epIdx]
                val epLabel = currentEp.label.ifBlank { currentEp.nodeId.ifBlank { "cloud_node_$epIdx" } }
                var currentSock: SSLSocket? = null
                try {
                    cancelOfflineDebounce()
                    val connGen = bridgeRouter.beginNewConnection()
                    activeConnectionGen = connGen
                    healthTracker.invalidateConnection(connGen)

                    val uri = URI(currentEp.url)
                    val host = uri.host ?: throw IllegalArgumentException("Invalid endpoint host")
                    val port = if (uri.port > 0) uri.port else 443
                    val sslSock = openPinnedSocket(currentEp, host, port) { created ->
                        currentSock = created
                        socket = created
                    }
                    currentSock = sslSock
                    socket = sslSock
                    if (!running.get()) {
                        throw IOException("transport stopped")
                    }
                    if (reconnectRequested.get()) {
                        throw IOException("hot_switch_pending")
                    }
                    val input = DataInputStream(BufferedInputStream(sslSock.inputStream, BUNDLE_WIRE_CHUNK_BYTES))
                    val output = sslSock.outputStream
                    outStream = output

                    val handshakeOutcome = performClientAuthHandshake(
                        input = input,
                        output = output,
                        ep = currentEp,
                        host = host,
                        port = port,
                        subscribedEntities = listOf(ownerEntity),
                        useWriteLock = true,
                        isPrimaryConnection = true,
                        connectionGen = connGen,
                    )
                    val negotiatedNodeId = handshakeOutcome.negotiatedNodeId
                    if (!running.get()) {
                        throw IOException("transport stopped")
                    }
                    if (reconnectRequested.get()) {
                        throw IOException("hot_switch_pending")
                    }
                    endpointNodeIds[currentEp.url] = negotiatedNodeId
                    currentEndpointUrl = currentEp.url
                    currentNodeId = negotiatedNodeId

                    // Adaptive foreground/background read idle timeout paired with dynamic PING/PONG
                    val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
                    sslSock.soTimeout = timing.readIdleTimeoutMs
                    val connectedAt = System.currentTimeMillis()
                    lastPongAtMs.set(connectedAt)
                    lastPingSentAtMs.set(connectedAt)

                    val connectedNodeKey = healthTracker.endpointKey(currentEp, negotiatedNodeId)
                    healthTracker.onNewConnection(connGen, connectedNodeKey)
                    connected.set(true)
                    backoffMs = INITIAL_BACKOFF_MS
                    rescheduleHeartbeat(timing.pingIntervalMs)
                    CatLinkDiagLogger.log("INFO", "Relay5G", "Connected node=$negotiatedNodeId label=$epLabel")
                    onConnectionState(true, "${currentEp.label.ifBlank { currentNodeId }} 5G加密直连")

                    val onlinePeersNow = bridgeRouter.onlinePeers()
                    healthTracker.onOnlinePeersObserved(connGen, connectedNodeKey, onlinePeersNow.size)
                    val primaryPeer = onlinePeersNow.firstOrNull { it.isPrimary } ?: onlinePeersNow.firstOrNull()
                    if (primaryPeer != null && primaryPeer.peerId.isNotBlank() && primaryPeer.peerId != peerId) {
                        gatewayPeerId = primaryPeer.peerId
                    }
                    val presenceRes = handshakeOutcome.presenceResult
                    if (presenceRes != null && presenceRes.accepted) {
                        if (presenceRes.events.isNotEmpty()) {
                            for (ev in presenceRes.events) {
                                onRealtimeEvent(ev)
                            }
                        } else if (presenceRes.authoritative) {
                            val snapJson = bridgeRouter.buildOnlineSnapshotJson()
                            onRealtimeEvent("""{"type":"machine_presence","data":$snapJson}""")
                        }
                        if (presenceRes.authoritative && onlinePeersNow.isEmpty() && activeEndpoints.size > 1) {
                            scheduleEmptyCloudProbe(connGen)
                        }
                    }

                    refreshGatewayPeerIdAsync()

                    // Apply signed topology snapshots delivered in AUTH_OK (v1 manifest / v3 domain_topology)
                    handshakeOutcome.authManifest?.let { mf ->
                        try {
                            onClusterManifestReceived?.invoke(mf)
                        } catch (t: Throwable) {
                            CatLinkDiagLogger.log("WARN", "Relay5G", "AUTH_OK manifest handler error: ${t.message}")
                        }
                    }
                    handshakeOutcome.authDomainTopology?.let { topo ->
                        try {
                            onDomainTopologyReceived?.invoke(topo)
                        } catch (t: Throwable) {
                            CatLinkDiagLogger.log("WARN", "Relay5G", "AUTH_OK domain_topology handler error: ${t.message}")
                        }
                    }
                    handshakeOutcome.authPublicTopology?.let { pubTopo ->
                        try {
                            onPublicTopologyReceived?.invoke(pubTopo)
                        } catch (t: Throwable) {
                            CatLinkDiagLogger.log("WARN", "Relay5G", "AUTH_OK public_topology handler error: ${t.message}")
                        }
                    }

                    // 5. Frame dispatch loop
                    while (running.get()) {
                        if (reconnectRequested.get()) {
                            throw IOException("hot_switch_pending")
                        }
                        val (fType, fPayload) = try {
                            readFrame(input)
                        } catch (ste: SocketTimeoutException) {
                            val curTiming = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
                            val sincePong = System.currentTimeMillis() - lastPongAtMs.get()
                            if (running.get() && sincePong < curTiming.pongTimeoutMs) {
                                try {
                                    sslSock.soTimeout = curTiming.readIdleTimeoutMs
                                } catch (_: Exception) {
                                }
                                continue
                            }
                            throw ste
                        }
                        handleIncomingFrame(fType, fPayload)
                    }
                } catch (t: Throwable) {
                    if (t is OutOfMemoryError) throw t
                    connected.set(false)
                    cancelOfflineDebounce()
                    cancelEmptyCloudProbe()
                    val disconnectedGen = bridgeRouter.onDisconnected()
                    activeConnectionGen = disconnectedGen
                    healthTracker.invalidateConnection(disconnectedGen)
                    currentNodeId = ""
                    currentEndpointUrl = ""
                    val oldSock = socket
                    socket = null
                    outStream = null
                    closeSocketInstance(oldSock)
                    closeSocketInstance(currentSock)
                    currentSock = null
                    failAllInflight(IllegalStateException("5G cloud connection interrupted: ${t.message ?: "disconnected"}", t))
                    if (!running.get()) break

                    val forced = reconnectRequested.compareAndSet(true, false)
                    // Clear interrupt flag if running is still true so subsequent connect/sleep is not aborted
                    Thread.interrupted()
                    CatLinkDiagLogger.log(
                        "WARN",
                        "Relay5G",
                        "Disconnected from $epLabel (forced=$forced): ${t.javaClass.simpleName}: ${t.message ?: "disconnected"}"
                    )

                    if (forced) {
                        val jitter = pendingReconnectJitterMs.coerceIn(0L, 5_000L)
                        pendingReconnectJitterMs = 0L
                        val sleepMs = computeForcedSleepMs(backoffMs, jitter)
                        if (sleepMs <= 150L + jitter) {
                            backoffMs = INITIAL_BACKOFF_MS
                        } else {
                            backoffMs = CatLinkNativeHelpers.computeReconnectBackoffMs(backoffMs, backgroundPowerSave)
                        }
                        val forcedStatus = pendingForcedStatusMessage ?: "网络切换，正在重连云阵列..."
                        pendingForcedStatusMessage = null
                        onConnectionState(false, forcedStatus)
                        try {
                            Thread.sleep(sleepMs)
                        } catch (_: InterruptedException) {
                            if (!running.get()) break
                            reconnectRequested.set(false)
                        }
                        continue
                    }

                    val isLocalNetErr = CloudNodeHealthTracker.isLocalNetworkUnreachableError(t)
                    val disconnectedKey = healthTracker.endpointKey(currentEp, endpointNodeIds[currentEp.url])
                    synchronized(cursorLock) {
                        if (activeEndpoints.size > 1) {
                            endpointCursor = healthTracker.pickPreferredEndpointIndex(
                                endpoints = activeEndpoints,
                                resolvedNodeIds = endpointNodeIds,
                                currentIndex = epIdx,
                                currentNodeKey = disconnectedKey,
                                preferAdvance = !isLocalNetErr,
                            )
                        }
                    }
                    onConnectionState(false, "云阵列切换重连中 (${t.message ?: "网络波动"})")
                    try {
                        Thread.sleep(backoffMs)
                    } catch (_: InterruptedException) {
                        if (!running.get()) break
                        // Woken up by forceReconnect() during backoff sleep; reset backoff and retry immediately
                        reconnectRequested.set(false)
                        backoffMs = INITIAL_BACKOFF_MS
                        continue
                    }
                    backoffMs = CatLinkNativeHelpers.computeReconnectBackoffMs(backoffMs, backgroundPowerSave)
                } finally {
                    closeSocketInstance(currentSock)
                }
            }
        } finally {
            ioThreadRef.compareAndSet(Thread.currentThread(), null)
        }
    }

    private fun handleIncomingFrame(frameType: Int, payloadBytes: ByteArray) {
        when (frameType) {
            FRAME_PING -> {
                try {
                    val ping = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    val pong = JSONObject()
                        .put("seq", ping.optLong("seq", 0L))
                        .put("client_ts_ms", ping.optLong("client_ts_ms", 0L))
                        .put("server_ts_ms", System.currentTimeMillis())
                        .put("node_state", "ACTIVE")
                        .put("free_bytes", 0L)
                    sendFrame(FRAME_PONG, pong.toString().toByteArray(Charsets.UTF_8))
                } catch (_: Exception) {
                }
            }

            FRAME_PONG -> {
                lastPongAtMs.set(System.currentTimeMillis())
            }

            FRAME_TOPOLOGY_UPDATE -> {
                if (clusterSecret.isNotBlank()) {
                    try {
                        val raw = JSONObject(String(payloadBytes, Charsets.UTF_8))
                        val manifest = raw.optJSONObject("manifest") ?: raw
                        onClusterManifestReceived?.invoke(manifest)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "Relay5G", "0x04 TOPOLOGY_UPDATE handling failed: ${t.message}")
                    }
                }
            }

            FRAME_DRAIN_NOTICE -> {
                try {
                    val notice = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    val rawJitter = notice.optLong("reconnect_jitter_ms", 0L).coerceIn(0L, 5_000L)
                    if (rawJitter > 0L) {
                        pendingReconnectJitterMs = (random.nextDouble() * rawJitter.toDouble()).toLong()
                    }
                    if (clusterSecret.isNotBlank()) {
                        notice.optJSONObject("manifest")?.let { mf ->
                            onClusterManifestReceived?.invoke(mf)
                        }
                    } else {
                        notice.optJSONObject("domain_topology")?.let { topo ->
                            try {
                                val strict = io.github.jurybu.catlink.social.LogicalArrayCodec.parseStrictJsonObject(
                                    topo.toString(),
                                    io.github.jurybu.catlink.social.LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 1,
                                )
                                onDomainTopologyReceived?.invoke(strict)
                            } catch (_: Throwable) {
                            }
                        }
                    }
                    notice.optJSONObject("public_topology")?.let { pubTopo ->
                        onPublicTopologyReceived?.invoke(pubTopo)
                    }
                    val drainingNode = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(notice, "node_id")
                        .ifBlank { currentNodeId }
                    val nodeState = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(notice, "node_state")
                        .ifBlank { "DRAINING" }
                        .uppercase(Locale.ROOT)
                    if (drainingNode.isNotEmpty() &&
                        drainingNode.equals(currentNodeId, ignoreCase = true) &&
                        (nodeState == "DRAINING" || nodeState == "RETIRED" || nodeState == "IDLE")
                    ) {
                        val switchedToIdx = synchronized(cursorLock) {
                            val idx = activeEndpoints.indexOfFirst { ep ->
                                !ep.nodeId.equals(drainingNode, ignoreCase = true) &&
                                    ConnectionConfig.normalizeBaseUrl(ep.url) != ConnectionConfig.normalizeBaseUrl(currentEndpointUrl)
                            }
                            if (idx >= 0) {
                                endpointCursor = idx
                            }
                            idx
                        }
                        if (switchedToIdx >= 0) {
                            CatLinkDiagLogger.log(
                                "INFO",
                                "Relay5G",
                                "Received 0x05 DRAIN_NOTICE ($nodeState) for active node $drainingNode; switching to endpoint[$switchedToIdx]"
                            )
                            triggerHotSwitchReconnect("drain_notice:$drainingNode")
                        }
                    }
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "Relay5G", "0x05 DRAIN_NOTICE handling failed: ${t.message}")
                }
            }

            FRAME_PUBLIC_TOPOLOGY_UPDATE -> {
                try {
                    val pubTopo = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    onPublicTopologyReceived?.invoke(pubTopo)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log("WARN", "Relay5G", "0x54 PUBLIC_TOPOLOGY_UPDATE handling failed: ${t.message}")
                }
            }

            FRAME_DOMAIN_TOPOLOGY_UPDATE -> {
                // Only accept 0x62 domain topology on zero-cluster-secret tenant v3 5G sockets;
                // cluster_secret Owner sockets use HMAC-verified ClusterManifest (0x04) as authoritative source.
                if (clusterSecret.isBlank()) {
                    try {
                        val rawStr = String(payloadBytes, Charsets.UTF_8)
                        val parsed = io.github.jurybu.catlink.social.LogicalArrayCodec.parseStrictJsonObject(
                            rawStr,
                            io.github.jurybu.catlink.social.LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 1,
                        )
                        val topo = parsed.optJSONObject("domain_topology") ?: parsed
                        onDomainTopologyReceived?.invoke(topo)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "Relay5G", "0x62 DOMAIN_TOPOLOGY_UPDATE handling failed: ${t.message}")
                    }
                }
            }

            FRAME_PEER_PRESENCE -> {
                try {
                    val connGen = activeConnectionGen
                    val frameJson = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    val res = bridgeRouter.applyPeerPresence(connGen, frameJson)
                    if (res.accepted) {
                        val onlineNow = bridgeRouter.onlinePeers()
                        if (onlineNow.isNotEmpty()) {
                            cancelEmptyCloudProbe()
                            healthTracker.onOnlinePeersObserved(connGen, currentActiveNodeKey(), onlineNow.size)
                        } else if (
                            res.pendingOfflineDelayMs == null &&
                            bridgeRouter.isPresenceAuthoritative() &&
                            emptyCloudProbeFuture.get() == null
                        ) {
                            scheduleEmptyCloudProbe(connGen)
                        }
                        for (ev in res.events) {
                            onRealtimeEvent(ev)
                        }
                        val delayMs = res.pendingOfflineDelayMs
                        if (delayMs != null) {
                            scheduleOfflineDebounce(connGen, delayMs)
                        } else {
                            cancelOfflineDebounce()
                        }
                    }
                } catch (_: Exception) {
                }
            }

            FRAME_BUNDLE_COMPLETE -> {
                try {
                    val msg = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    val reqId = msg.optString("req_id", "").trim()
                    val bundleId = msg.optString("bundle_id", "").trim()
                    val target = if (reqId.isNotEmpty()) {
                        pendingBundleOps.remove(reqId)
                    } else {
                        null
                    } ?: if (bundleId.isNotEmpty()) {
                        pendingBundleOpsByBundleId.remove(bundleId)
                    } else {
                        null
                    }
                    if (target != null) {
                        if (bundleId.isNotEmpty()) pendingBundleOpsByBundleId.remove(bundleId, target)
                        if (reqId.isNotEmpty()) pendingBundleOps.remove(reqId, target)
                        target.complete(msg)
                    }
                } catch (_: Exception) {
                }
            }

            FRAME_BUNDLE_DOWNLOAD_RES -> {
                try {
                    val decoded = CatLinkRelayCrypto.decodeHybridFramePayload(payloadBytes)
                    val reqId = decoded.header.optString("req_id", "").trim()
                    val bundleId = decoded.header.optString("bundle_id", "").trim()
                    val session = if (reqId.isNotEmpty()) {
                        pendingDownloads[reqId]
                    } else {
                        pendingDownloads.values.firstOrNull { it.bundleId == bundleId }
                    }
                    session?.enqueueChunk(decoded.header, decoded.data)
                } catch (_: Exception) {
                }
            }

            FRAME_ERROR_FRAME -> {
                try {
                    val errObj = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    val reqId = errObj.optString("req_id", "").trim()
                    val code = errObj.optString("code", "REMOTE_ERROR").ifBlank { "REMOTE_ERROR" }
                    val message = errObj.optString("message", "Cloud relay error").ifBlank { "Cloud relay error" }
                    val ex = IllegalStateException("[$code] $message")

                    if (reqId.isNotEmpty()) {
                        val bFut = pendingBundleOps.remove(reqId)
                        if (bFut != null) {
                            bFut.completeExceptionally(ex)
                        }
                        val dl = pendingDownloads[reqId]
                        if (dl != null) {
                            dl.fail(ex)
                        }
                        val rpcFut = pendingRpcs.remove(reqId)
                        if (rpcFut != null) {
                            rpcFut.completeExceptionally(ex)
                        }
                    } else if (code.startsWith("BUNDLE_")) {
                        // Server emits req_id=null on 0x21 BUNDLE_CHUNK_ERROR; abort active upload immediately.
                        for ((_, abortRef) in activeUploadChunkAborts) {
                            abortRef.compareAndSet(null, ex)
                        }
                        for ((_, fut) in pendingBundleOps) {
                            fut.completeExceptionally(ex)
                        }
                    }
                } catch (_: Exception) {
                }
            }

            FRAME_RELAY_ENVELOPE -> {
                try {
                    val env = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    val msgId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "msg_id")
                    val fromPeer = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "from_peer")
                    val targetEntity = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "target_entity")
                        .ifBlank { ownerEntity }
                    val originKind = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "origin_kind")
                        .ifBlank { "agent_peer" }
                    val createdAt = env.optLong("created_at_ms", System.currentTimeMillis())
                    val nonceHex = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "nonce_hex")
                    val ctB64 = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "ciphertext_b64")
                    if (nonceHex.length != 24 || ctB64.isEmpty()) return

                    val encScheme = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "enc_scheme")
                    val compression = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "compression")
                        .ifBlank { "none" }
                    val plainSha256 = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "plain_sha256")

                    if (encScheme == io.github.jurybu.catlink.social.LogicalArrayCodec.SCHEME_V3_WEBHOOK_SEALED) {
                        val tenantAuth = tenantAuthProvider?.invoke() ?: return
                        val domainId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "domain_id")
                            .ifBlank { negotiatedDomainId.ifBlank { tenantAuth.domainId } }
                        val ephPk = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "eph_x25519_pk")
                        val msgSaltHex = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "msg_salt_hex")
                        val decrypted = io.github.jurybu.catlink.social.LogicalArrayCodec.unsealWebhookEnvelopeV3(
                            recipientAccountX25519SkRaw32 = tenantAuth.accountX25519Sk32,
                            domainId = domainId,
                            tenantUid = tenantAuth.uid,
                            targetEntity = targetEntity,
                            msgId = msgId,
                            ephX25519PkHex = ephPk,
                            createdAtMs = createdAt,
                            msgSaltHex = msgSaltHex,
                            nonceHex = nonceHex,
                            ciphertextB64 = ctB64,
                            plainSha256 = plainSha256.ifBlank { null },
                        )
                        val plainBytes = CatLinkRelayCrypto.decompressEnvelopePayload(
                            decrypted = decrypted,
                            compression = compression,
                            expectedPlainSha256 = "",
                            maxOutputBytes = 4 * 1024 * 1024,
                        )
                        val rawWebhookText = String(plainBytes, Charsets.UTF_8)
                        // Hard read-only lock: v3_webhook_sealed must never trigger internal control ops or AI execution
                        val cleanWebhook = JSONObject()
                            .put("msg_id", msgId)
                            .put("dedupe_key", io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "dedupe_key").ifBlank { msgId })
                            .put("target_entity", targetEntity)
                            .put("from_peer", fromPeer.ifBlank { "webhook" })
                            .put("from_machine", "webhook")
                            .put("origin_kind", "external_webhook")
                            .put("created_at_ms", createdAt)
                            .put("op", "webhook_event")
                            .put("body", rawWebhookText)
                            .put("meta", JSONObject().put("untrusted_external_webhook", true))
                            .put("bundle_ref", JSONObject.NULL)
                            .put("sender_display", JSONObject().put("title", "External Webhook"))
                            .put("states", JSONArray())
                        onRealtimeEvent(JSONObject().put("type", "message").put("data", cleanWebhook).toString())
                        return
                    }

                    var isHistoricalRevokedDevice = false
                    var revokedSenderAtMs: Long? = null
                    val plainBytes = if (encScheme == io.github.jurybu.catlink.social.LogicalArrayCodec.SCHEME_V3_TENANT_AEAD) {
                        val tenantAuth = tenantAuthProvider?.invoke() ?: return
                        val domainId = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "domain_id")
                            .ifBlank { negotiatedDomainId.ifBlank { tenantAuth.domainId } }
                        val colonIdx = fromPeer.indexOf(':')
                        if (colonIdx <= 0) return
                        val fromPeerUid = fromPeer.substring(0, colonIdx).trim()
                        val senderDevId = fromPeer.substring(colonIdx + 1).trim()
                        if (fromPeerUid != tenantAuth.uid || senderDevId.isEmpty()) return
                        val explicitFromUid = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "from_uid")
                        if (explicitFromUid.isNotEmpty() && explicitFromUid != tenantAuth.uid) return

                        revokedSenderAtMs = tenantAuth.getDeviceRevokedAtMs(tenantAuth.uid, senderDevId)
                            ?: if (tenantAuth.isDeviceRevoked(tenantAuth.uid, senderDevId)) 0L else null
                        val preDecision = evaluateRevokedDeviceEnvelope(revokedSenderAtMs, createdAt, originKind)
                        if (preDecision == RevokedEnvelopeDecision.DROP) return
                        isHistoricalRevokedDevice = (preDecision == RevokedEnvelopeDecision.ALLOW_READONLY_HISTORY)

                        var senderDevPk: String? = null
                        val embeddedCertObj = env.optJSONObject("sender_device_cert")
                        if (embeddedCertObj != null) {
                            val cert = io.github.jurybu.catlink.social.DeviceCert.fromJson(embeddedCertObj)
                            if (cert != null &&
                                cert.uid == tenantAuth.uid &&
                                cert.deviceId == senderDevId &&
                                cert.accountEd25519Pk.equals(tenantAuth.deviceCert.accountEd25519Pk, ignoreCase = true) &&
                                io.github.jurybu.catlink.social.SocialCrypto.verifyDeviceCertJson(embeddedCertObj)
                            ) {
                                senderDevPk = cert.deviceEd25519Pk
                            }
                        }
                        if (senderDevPk == null) {
                            senderDevPk = tenantAuth.resolveKnownDeviceEdPk(tenantAuth.uid, senderDevId)
                        }
                        if (senderDevPk.isNullOrBlank()) return
                        val decrypted = io.github.jurybu.catlink.social.LogicalArrayCodec.decryptTenantEnvelopeV3(
                            accountMasterSeed32 = tenantAuth.accountMasterSeed32,
                            senderDeviceEd25519PkHex = senderDevPk,
                            domainId = domainId,
                            tenantUid = tenantAuth.uid,
                            targetEntity = targetEntity,
                            msgId = msgId,
                            fromPeer = fromPeer,
                            originKind = originKind,
                            compression = compression,
                            createdAtMs = createdAt,
                            msgSaltHex = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "msg_salt_hex"),
                            nonceHex = nonceHex,
                            ciphertextB64 = ctB64,
                            plainSha256 = plainSha256.ifBlank { null },
                            senderSigHex = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "sender_sig_hex"),
                        )
                        CatLinkRelayCrypto.decompressEnvelopePayload(
                            decrypted = decrypted,
                            compression = compression,
                            expectedPlainSha256 = "",
                            maxOutputBytes = 4 * 1024 * 1024,
                        )
                    } else {
                        if (clusterSecret.isBlank()) return
                        val key = CatLinkRelayCrypto.deriveEntityAeadKey(clusterSecret, targetEntity)
                        val aad = CatLinkRelayCrypto.buildEnvelopeAad(msgId, fromPeer, targetEntity, originKind, createdAt)
                        val combined = Base64.decode(ctB64, Base64.DEFAULT)
                        val decrypted = CatLinkRelayCrypto.chacha20Poly1305Decrypt(
                            key,
                            CatLinkRelayCrypto.fromHex(nonceHex),
                            combined,
                            aad
                        )
                        CatLinkRelayCrypto.decompressEnvelopePayload(
                            decrypted = decrypted,
                            compression = compression,
                            expectedPlainSha256 = plainSha256,
                            maxOutputBytes = 4 * 1024 * 1024,
                        )
                    }
                    val payloadObj = JSONObject(String(plainBytes, Charsets.UTF_8))
                    val op = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(payloadObj, "op")
                        .ifBlank { "message" }

                    if (isHistoricalRevokedDevice) {
                        // Plan_v11 §2.7: messages strictly predating (revoked_at_ms - 60s) from a revoked device
                        // are read-only history display only and MUST NEVER trigger any control op.
                        if (evaluateRevokedDeviceEnvelope(revokedSenderAtMs, createdAt, originKind, op) !=
                            RevokedEnvelopeDecision.ALLOW_READONLY_HISTORY
                        ) {
                            return
                        }
                        val logicalTarget = payloadObj.optJSONObject("meta")
                            ?.let { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(it, "conversation_entity") }
                            ?.ifBlank { targetEntity } ?: targetEntity
                        val histMeta = payloadObj.optJSONObject("meta")?.let { JSONObject(it.toString()) } ?: JSONObject()
                        histMeta.put("historical_revoked_sender", true)
                        val cleanHist = buildCleanRelayMessageJson(
                            msgId = msgId,
                            dedupeKey = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "dedupe_key").ifBlank { msgId },
                            targetEntity = logicalTarget,
                            fromPeer = fromPeer,
                            fromMachine = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "from_machine"),
                            originKind = originKind,
                            createdAtMs = createdAt,
                            op = op,
                            payloadObj = payloadObj,
                            metaOverride = histMeta,
                        )
                        onRealtimeEvent(JSONObject().put("type", "message").put("data", cleanHist).toString())
                        return
                    }

                    if (op == "catlink_rpc_reply") {
                        if (fromPeer.isNotBlank() && fromPeer != peerId) {
                            gatewayPeerId = fromPeer
                        }
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val reqId = meta.optString("req_id", "")
                        val status = meta.optInt("status", 200)
                        val encoding = meta.optString("encoding", "json")
                        var bodyStr = payloadObj.optString("body", "{}")
                        if (encoding == "deflate-base64") {
                            bodyStr = try {
                                inflateZlibBase64(bodyStr)
                            } catch (inflateErr: Exception) {
                                CatLinkDiagLogger.log(
                                    "WARN",
                                    "Relay5G",
                                    "RPC reply inflate failed for reqId=$reqId: ${inflateErr.javaClass.simpleName}: ${inflateErr.message ?: "inflate_error"}"
                                )
                                pendingRpcs.remove(reqId)?.completeExceptionally(
                                    IllegalStateException("5G 响应解压失败或超出体积上限: ${inflateErr.message ?: "inflate_error"}", inflateErr)
                                )
                                return
                            }
                        }
                        val replyPeerId = fromPeer.takeIf { it.isNotBlank() && it != peerId }
                        val replyMachineId = if (replyPeerId != null) {
                            bridgeRouter.onlinePeers().firstOrNull { it.peerId == replyPeerId }?.machineId
                                ?: io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "from_machine")
                                    .takeIf { RelayBridgeRouter.isValidMachineId(it) }
                        } else {
                            null
                        }
                        pendingRpcs.remove(reqId)?.complete(
                            RpcHttpResponse(
                                status = status,
                                bodyJson = bodyStr,
                                handledByMachine = replyMachineId,
                                handledByPeerId = replyPeerId,
                            )
                        )
                        return
                    }

                    if (op == "catlink_read_sync") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val eid = meta.optString("entity_id", "").trim()
                        if (eid.isEmpty()) return
                        val readCursorSeq = meta.optLong("read_cursor_seq", 0L)
                        val ver = readCursorSeq.toString()
                        val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
                            authToken = authToken,
                            op = op,
                            entityId = eid,
                            versionToken = ver,
                            payloadFields = mapOf("read_cursor_seq" to readCursorSeq),
                        )
                        val expectedV1 = CatLinkRelayCrypto.computeSyncProof(authToken, op, eid, ver)
                        val proofV2Obj = meta.opt("sync_proof_v2")
                        val proofValid = if (proofV2Obj is String) {
                            CatLinkRelayCrypto.constantTimeHexEquals(proofV2Obj, expectedV2)
                        } else {
                            val legacy = meta.optString("sync_proof", "")
                            CatLinkRelayCrypto.constantTimeHexEquals(legacy, expectedV2) ||
                                CatLinkRelayCrypto.constantTimeHexEquals(legacy, expectedV1)
                        }
                        if (proofValid) {
                            onRealtimeEvent(JSONObject().put("type", "read_sync").put("data", meta).toString())
                        }
                        return
                    }

                    if (op == "catlink_pref_sync") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val eid = meta.optString("entity_id", "").trim()
                        if (eid.isEmpty()) return
                        val updatedAtMs = meta.optLong("updated_at_ms", 0L)
                        val ver = updatedAtMs.toString()
                        val v2Fields = LinkedHashMap<String, Any?>()
                        val mutedVal = meta.opt("muted")
                        if (mutedVal is Boolean) v2Fields["muted"] = mutedVal
                        val pinnedVal = meta.opt("pinned")
                        if (pinnedVal is Boolean) v2Fields["pinned"] = pinnedVal
                        val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
                            authToken = authToken,
                            op = op,
                            entityId = eid,
                            versionToken = ver,
                            payloadFields = v2Fields,
                        )
                        val expectedV1 = CatLinkRelayCrypto.computeSyncProof(authToken, op, eid, ver)
                        val proofV2Obj = meta.opt("sync_proof_v2")
                        val proofValid = if (proofV2Obj is String) {
                            CatLinkRelayCrypto.constantTimeHexEquals(proofV2Obj, expectedV2)
                        } else {
                            val legacy = meta.optString("sync_proof", "")
                            CatLinkRelayCrypto.constantTimeHexEquals(legacy, expectedV2) ||
                                CatLinkRelayCrypto.constantTimeHexEquals(legacy, expectedV1)
                        }
                        if (proofValid) {
                            onRealtimeEvent(JSONObject().put("type", "conversation_pref_updated").put("data", meta).toString())
                        }
                        return
                    }

                    if (op == "catlink_profile_sync") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val updatedAtMs = meta.optLong("updated_at_ms", 0L)
                        if (updatedAtMs <= 0L) return
                        val bodyStr = payloadObj.optString("body", "")
                        val profileJson = meta.optJSONObject("profile") ?: try {
                            if (bodyStr.isNotBlank()) JSONObject(bodyStr) else null
                        } catch (_: Exception) {
                            null
                        } ?: return
                        val replaceFlag = meta.optBoolean("replace", false)
                        val allowedEmpty = extractAllowedEmptyCategories(meta.optJSONArray("allowed_empty_categories"))
                        val proofV2Obj = meta.opt("sync_proof_v2")
                        val proofProvided = if (proofV2Obj is String) {
                            proofV2Obj
                        } else {
                            meta.optString("sync_proof", "")
                        }
                        if (!verifyProfileSyncProof(
                                authToken = authToken,
                                updatedAtMs = updatedAtMs,
                                profileJson = profileJson,
                                replaceFlag = replaceFlag,
                                allowedEmptyCategories = allowedEmpty,
                                proofProvided = proofProvided,
                            )
                        ) {
                            return
                        }
                        onRealtimeEvent(JSONObject().put("type", "profile_sync").put("data", profileJson).toString())
                        return
                    }

                    if (op == "catlink_avatar_sync") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val updatedAtMs = meta.optLong("updated_at_ms", 0L)
                        if (updatedAtMs <= 0L) return
                        val proofProvided = meta.optString("sync_proof_v2", "").ifBlank { meta.optString("sync_proof", "") }
                        val rawBody = payloadObj.optString("body", "")
                        val verifiedItems = verifyAndExtractAvatarSyncItems(
                            authToken = authToken,
                            updatedAtMs = updatedAtMs,
                            rawBody = rawBody,
                            proofProvided = proofProvided,
                        ) ?: return
                        val evData = JSONObject()
                            .put("items", verifiedItems)
                            .put("updated_at_ms", updatedAtMs)
                        onRealtimeEvent(JSONObject().put("type", "profile_avatars_updated").put("data", evData).toString())
                        return
                    }

                    if (op == "catlink_request_client_logs") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val reqId = meta.optString("request_id", "").trim()
                        if (reqId.isEmpty()) return
                        val requestedAtMs = meta.optLong("requested_at_ms", 0L)
                        val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
                            authToken = authToken,
                            op = op,
                            entityId = "diagnostics",
                            versionToken = reqId,
                            payloadFields = mapOf(
                                "target_device_id" to meta.optString("target_device_id", ""),
                                "target_platform" to meta.optString("target_platform", ""),
                                "reason" to meta.optString("reason", ""),
                                "requested_at_ms" to requestedAtMs,
                            ),
                        )
                        val proofProvided = meta.optString("sync_proof_v2", "")
                        if (CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expectedV2)) {
                            onRealtimeEvent(
                                JSONObject()
                                    .put("type", "request_client_logs")
                                    .put("data", meta)
                                    .toString()
                            )
                        }
                        return
                    }

                    if (op == "catlink_phone_diag_request") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        if (io.github.jurybu.catlink.diag.PhoneDiagnosticProbe.verifyDiagRequestProof(authToken, meta)) {
                            onRealtimeEvent(
                                JSONObject()
                                    .put("type", "phone_diag_request")
                                    .put("data", meta)
                                    .toString()
                            )
                        }
                        return
                    }

                    if (op == "catlink_adb_auth_request") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        if (io.github.jurybu.catlink.adb.AdbAuthProtocol.verifyAuthRequestProof(authToken, meta)) {
                            onRealtimeEvent(
                                JSONObject()
                                    .put("type", "adb_auth_request")
                                    .put("data", meta)
                                    .toString()
                            )
                        }
                        return
                    }

                    if (op == "catlink_adb_revoked") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        if (io.github.jurybu.catlink.adb.AdbAuthProtocol.verifyRevokedProof(authToken, meta)) {
                            onRealtimeEvent(
                                JSONObject()
                                    .put("type", "adb_revoked")
                                    .put("data", meta)
                                    .toString()
                            )
                        }
                        return
                    }

                    if (op == "catlink_remote_clipboard") {
                        val meta = payloadObj.optJSONObject("meta") ?: return
                        val devId = meta.optString("device_id", "").trim()
                        val seq = meta.optLong("seq", -1L)
                        if (devId.isEmpty() || seq < 0L) return
                        val originDeviceId = meta.optString("origin_device_id", "")
                        val sha256 = meta.optString("sha256", "")
                        val updatedAtMs = meta.optLong("updated_at_ms", 0L)
                        val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
                            authToken = authToken,
                            op = op,
                            entityId = devId,
                            versionToken = seq.toString(),
                            payloadFields = mapOf(
                                "origin_device_id" to originDeviceId,
                                "sha256" to sha256,
                                "updated_at_ms" to updatedAtMs,
                            ),
                        )
                        val proofProvided = meta.optString("sync_proof_v2", "").ifBlank {
                            meta.optString("sync_proof", "")
                        }
                        if (CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expectedV2)) {
                            val eventData = JSONObject()
                                .put("device_id", devId)
                                .put("origin_device_id", originDeviceId)
                                .put("seq", seq)
                                .put("sha256", sha256)
                                .put("text", payloadObj.optString("body", ""))
                                .put("updated_at_ms", updatedAtMs)
                            onRealtimeEvent(
                                JSONObject()
                                    .put("type", "remote_clipboard")
                                    .put("data", eventData)
                                    .toString()
                            )
                        }
                        return
                    }

                    if (op == "catlink_remote_privacy_state") {
                        handleRemotePrivacyStateFrame(
                            fromPeer = fromPeer,
                            targetEntity = targetEntity,
                            createdAtMs = createdAt,
                            payloadObj = payloadObj,
                        )
                        return
                    }

                    if (op == "catlink_device_presence") {
                        handleDevicePresenceFrame(
                            fromPeer = fromPeer,
                            targetEntity = targetEntity,
                            payloadObj = payloadObj,
                        )
                        return
                    }

                    if (originKind == "system_control") {
                        return
                    }

                    val logicalTarget = payloadObj.optJSONObject("meta")
                        ?.let { io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(it, "conversation_entity") }
                        ?.ifBlank { targetEntity } ?: targetEntity

                    val clean = buildCleanRelayMessageJson(
                        msgId = msgId,
                        dedupeKey = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "dedupe_key").ifBlank { msgId },
                        targetEntity = logicalTarget,
                        fromPeer = fromPeer,
                        fromMachine = io.github.jurybu.catlink.social.LogicalArrayCodec.optCleanString(env, "from_machine"),
                        originKind = originKind,
                        createdAtMs = createdAt,
                        op = op,
                        payloadObj = payloadObj,
                    )

                    if (op == "owner_outbound" && (logicalTarget == "owner:inbox" || logicalTarget == "P_owner")) {
                        onRealtimeEvent(JSONObject().put("type", "owner_notification").put("data", clean).toString())
                    } else {
                        onRealtimeEvent(JSONObject().put("type", "message").put("data", clean).toString())
                    }
                } catch (_: Exception) {
                }
            }

            FRAME_STATE_TRACK_UPDATE -> {
                try {
                    val st = JSONObject(String(payloadBytes, Charsets.UTF_8))
                    onRealtimeEvent(JSONObject().put("type", "state_update").put("data", st).toString())
                } catch (_: Exception) {
                }
            }
        }
    }

    internal fun handleRemotePrivacyStateFrame(
        fromPeer: String,
        targetEntity: String,
        createdAtMs: Long,
        payloadObj: JSONObject,
    ): Boolean {
        if (fromPeer.isBlank() || fromPeer == peerId) return false
        if (targetEntity.isNotBlank() && targetEntity != ownerEntity) return false
        val meta = payloadObj.optJSONObject("meta") ?: return false
        val bodyStr = payloadObj.optString("body", "")
        val bodyObj = if (bodyStr.trimStart().startsWith("{")) {
            try {
                JSONObject(bodyStr)
            } catch (_: Exception) {
                null
            }
        } else {
            null
        }
        val devId = optNonNullString(meta, "device_id")
            ?: optNonNullString(bodyObj, "device_id")
            ?: return false
        val privacyActive = optBooleanCompat(meta, "privacy_active")
            ?: optBooleanCompat(bodyObj, "privacy_active")
            ?: false
        val rawMode = optNonNullString(meta, "privacy_mode")
            ?: optNonNullString(bodyObj, "privacy_mode")
            ?: "none"
        val effectiveMode = if (privacyActive) rawMode else "none"
        val privacyLost = optBooleanCompat(meta, "privacy_lost")
            ?: optBooleanCompat(bodyObj, "privacy_lost")
            ?: false
        val reason = optNonNullString(meta, "reason")
            ?: optNonNullString(bodyObj, "reason")
        val privacyWarning = optNonNullString(meta, "privacy_warning")
            ?: optNonNullString(meta, "warning")
            ?: optNonNullString(bodyObj, "privacy_warning")
            ?: optNonNullString(bodyObj, "warning")
        val ts = optPositiveLong(meta, "ts")
            ?: optPositiveLong(meta, "updated_at_ms")
            ?: optPositiveLong(bodyObj, "ts")
            ?: optPositiveLong(bodyObj, "updated_at_ms")
            ?: createdAtMs

        if (!verifyRemotePrivacyStateProof(
                meta = meta,
                bodyStr = bodyStr,
                devId = devId,
                privacyActive = privacyActive,
                rawMode = rawMode,
                privacyLost = privacyLost,
                reason = reason,
                privacyWarning = privacyWarning,
                ts = ts,
            )
        ) {
            return false
        }

        val cacheKey = devId.lowercase(Locale.ROOT)
        val prev = devicePrivacySnapshots[cacheKey]
        if (prev != null && ts > 0L && ts < prev.updatedAtMs) {
            return false
        }
        putDevicePrivacySnapshot(
            cacheKey = cacheKey,
            snapshot = DevicePrivacySnapshot(
                privacyActive = privacyActive,
                privacyMode = effectiveMode,
                privacyWarning = privacyWarning ?: if (privacyLost) reason else null,
                updatedAtMs = if (ts > 0L) ts else System.currentTimeMillis(),
            ),
        )

        val eventData = JSONObject()
            .put("device_id", devId)
            .put("privacy_active", privacyActive)
            .put("privacy_mode", effectiveMode)
            .put("privacy_lost", privacyLost)
            .put("reason", reason ?: JSONObject.NULL)
            .put("privacy_warning", privacyWarning ?: JSONObject.NULL)
            .put("ts", if (ts > 0L) ts else createdAtMs)
        onRealtimeEvent(
            JSONObject()
                .put("type", "remote_privacy_state")
                .put("data", eventData)
                .toString()
        )
        return true
    }

    internal fun handleDevicePresenceFrame(
        fromPeer: String,
        targetEntity: String,
        payloadObj: JSONObject,
        nowMs: Long = System.currentTimeMillis(),
    ): Boolean {
        if (fromPeer.isBlank() || fromPeer == peerId) return false
        if (targetEntity.isNotBlank() && targetEntity != ownerEntity) return false
        val bodyStr = payloadObj.optString("body", "")
        if (bodyStr.isEmpty()) return false
        val bodyBytes = bodyStr.toByteArray(Charsets.UTF_8)
        if (bodyBytes.size > MAX_DEVICE_PRESENCE_BYTES) return false

        val meta = payloadObj.optJSONObject("meta") ?: return false
        val metaDevId = optNonNullString(meta, "device_id") ?: return false
        val updatedAtMs = optPositiveLong(meta, "updated_at_ms") ?: return false
        if (kotlin.math.abs(nowMs - updatedAtMs) > DEVICE_PRESENCE_TIMESTAMP_WINDOW_MS) return false

        val bodySha = CatLinkRelayCrypto.sha256Hex(bodyBytes)
        val declaredSha = optNonNullString(meta, "payload_sha256") ?: return false
        if (!CatLinkRelayCrypto.constantTimeHexEquals(declaredSha, bodySha)) return false

        val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
            authToken = authToken,
            op = "catlink_device_presence",
            entityId = metaDevId,
            versionToken = updatedAtMs.toString(),
            payloadFields = mapOf("payload_sha256" to bodySha),
        )
        val proofProvided = optNonNullString(meta, "sync_proof_v2")
            ?: optNonNullString(meta, "sync_proof")
            ?: return false
        if (!CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expectedV2)) return false

        val presenceObj = try {
            JSONObject(bodyStr)
        } catch (_: Exception) {
            return false
        }
        val hasPrivacyFields = presenceObj.has("privacy_active") ||
            presenceObj.has("privacy_mode") ||
            presenceObj.has("privacy_warning")
        if (!hasPrivacyFields) return false

        val devId = optNonNullString(presenceObj, "device_id") ?: metaDevId
        val nextActive = optBooleanCompat(presenceObj, "privacy_active") ?: false
        val rawMode = optNonNullString(presenceObj, "privacy_mode") ?: "none"
        val nextMode = if (nextActive) rawMode else "none"
        val nextWarning = optNonNullString(presenceObj, "privacy_warning")
            ?: optNonNullString(presenceObj, "warning")
        val presenceTs = optPositiveLong(presenceObj, "updated_at_ms") ?: updatedAtMs

        val cacheKey = devId.lowercase(Locale.ROOT)
        val prev = devicePrivacySnapshots[cacheKey]
        if (prev != null && presenceTs < prev.updatedAtMs) {
            return false
        }
        val nextSnap = DevicePrivacySnapshot(
            privacyActive = nextActive,
            privacyMode = nextMode,
            privacyWarning = nextWarning,
            updatedAtMs = presenceTs,
        )
        putDevicePrivacySnapshot(cacheKey, nextSnap)

        val shouldEmit = if (prev == null) {
            nextActive || !nextWarning.isNullOrBlank()
        } else {
            prev.privacyActive != nextActive ||
                !prev.privacyMode.equals(nextMode, ignoreCase = true) ||
                prev.privacyWarning != nextWarning
        }
        if (!shouldEmit) return false

        val privacyLost = !nextWarning.isNullOrBlank()
        val eventData = JSONObject()
            .put("device_id", devId)
            .put("privacy_active", nextActive)
            .put("privacy_mode", nextMode)
            .put("privacy_lost", privacyLost)
            .put("reason", nextWarning ?: JSONObject.NULL)
            .put("privacy_warning", nextWarning ?: JSONObject.NULL)
            .put("ts", presenceTs)
        onRealtimeEvent(
            JSONObject()
                .put("type", "remote_privacy_state")
                .put("data", eventData)
                .toString()
        )
        return true
    }

    private fun verifyRemotePrivacyStateProof(
        meta: JSONObject,
        bodyStr: String,
        devId: String,
        privacyActive: Boolean,
        rawMode: String,
        privacyLost: Boolean,
        reason: String?,
        privacyWarning: String?,
        ts: Long,
    ): Boolean {
        val op = "catlink_remote_privacy_state"
        val proofV2 = optNonNullString(meta, "sync_proof_v2")
        val legacyProof = optNonNullString(meta, "sync_proof")
        val proofProvided = proofV2 ?: legacyProof ?: return false

        val versionTokens = LinkedHashSet<String>()
        optNonNullLong(meta, "seq")?.takeIf { it >= 0L }?.let { versionTokens.add(it.toString()) }
        optPositiveLong(meta, "updated_at_ms")?.let { versionTokens.add(it.toString()) }
        optPositiveLong(meta, "ts")?.let { versionTokens.add(it.toString()) }
        if (ts > 0L) versionTokens.add(ts.toString())
        if (versionTokens.isEmpty()) return false

        val declaredSha = optNonNullString(meta, "payload_sha256")
        if (declaredSha != null && bodyStr.isNotEmpty()) {
            val actualSha = CatLinkRelayCrypto.sha256Hex(bodyStr.toByteArray(Charsets.UTF_8))
            if (CatLinkRelayCrypto.constantTimeHexEquals(declaredSha, actualSha)) {
                val shaFields = mapOf("payload_sha256" to actualSha)
                for (vt in versionTokens) {
                    val expected = CatLinkRelayCrypto.computeSyncProofV2(authToken, op, devId, vt, shaFields)
                    if (CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expected)) return true
                }
            }
        }

        val candidatePayloads = ArrayList<Map<String, Any?>>(6)
        candidatePayloads.add(
            mapOf(
                "privacy_active" to privacyActive,
                "privacy_mode" to rawMode,
                "privacy_lost" to privacyLost,
                "reason" to (reason ?: ""),
                "privacy_warning" to (privacyWarning ?: ""),
                "ts" to ts,
            )
        )
        candidatePayloads.add(
            mapOf(
                "privacy_active" to privacyActive,
                "privacy_mode" to rawMode,
                "privacy_lost" to privacyLost,
                "reason" to (reason ?: ""),
                "privacy_warning" to (privacyWarning ?: ""),
            )
        )
        candidatePayloads.add(
            mapOf(
                "privacy_active" to privacyActive,
                "privacy_mode" to rawMode,
                "privacy_lost" to privacyLost,
                "reason" to (reason ?: ""),
                "updated_at_ms" to (optPositiveLong(meta, "updated_at_ms") ?: ts),
            )
        )
        candidatePayloads.add(
            mapOf(
                "privacy_active" to privacyActive,
                "privacy_mode" to rawMode,
                "privacy_lost" to privacyLost,
                "reason" to (reason ?: ""),
            )
        )

        val dynamicMetaWithVer = LinkedHashMap<String, Any?>()
        val dynamicMetaWithoutVer = LinkedHashMap<String, Any?>()
        val keys = meta.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            if (k == "sync_proof" || k == "sync_proof_v2" || k == "device_id") continue
            val v = meta.opt(k)
            val normVal = if (v == JSONObject.NULL) null else v
            dynamicMetaWithVer[k] = normVal
            if (k != "ts" && k != "updated_at_ms" && k != "seq") {
                dynamicMetaWithoutVer[k] = normVal
            }
        }
        if (dynamicMetaWithVer.isNotEmpty()) candidatePayloads.add(dynamicMetaWithVer)
        if (dynamicMetaWithoutVer.isNotEmpty()) candidatePayloads.add(dynamicMetaWithoutVer)

        for (vt in versionTokens) {
            for (fields in candidatePayloads) {
                val expected = CatLinkRelayCrypto.computeSyncProofV2(authToken, op, devId, vt, fields)
                if (CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expected)) return true
            }
            if (proofV2 == null && legacyProof != null) {
                val expectedV1 = CatLinkRelayCrypto.computeSyncProof(authToken, op, devId, vt)
                if (CatLinkRelayCrypto.constantTimeHexEquals(legacyProof, expectedV1)) return true
            }
        }
        return false
    }

    private fun putDevicePrivacySnapshot(cacheKey: String, snapshot: DevicePrivacySnapshot) {
        if (!devicePrivacySnapshots.containsKey(cacheKey) &&
            devicePrivacySnapshots.size >= MAX_DEVICE_PRIVACY_CACHE_SIZE
        ) {
            val oldestKey = devicePrivacySnapshots.entries
                .minByOrNull { it.value.updatedAtMs }
                ?.key
            if (oldestKey != null) {
                devicePrivacySnapshots.remove(oldestKey)
            }
        }
        devicePrivacySnapshots[cacheKey] = snapshot
    }

    private fun optNonNullString(obj: JSONObject?, key: String): String? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return obj.optString(key, "").trim().takeIf { it.isNotEmpty() }
    }

    private fun optNonNullLong(obj: JSONObject?, key: String): Long? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return when (val v = obj.opt(key)) {
            is Number -> v.toLong()
            is String -> v.trim().toLongOrNull()
            else -> null
        }
    }

    private fun optPositiveLong(obj: JSONObject?, key: String): Long? =
        optNonNullLong(obj, key)?.takeIf { it > 0L }

    private fun optBooleanCompat(obj: JSONObject?, key: String): Boolean? {
        if (obj == null || !obj.has(key) || obj.isNull(key)) return null
        return when (val v = obj.opt(key)) {
            is Boolean -> v
            is Number -> v.toInt() != 0
            is String -> when (v.trim().lowercase(Locale.ROOT)) {
                "true", "1", "yes" -> true
                "false", "0", "no" -> false
                else -> null
            }
            else -> null
        }
    }

    private fun openPinnedSocket(
        ep: RelayEndpoint,
        host: String,
        port: Int,
        onSocketCreated: ((SSLSocket) -> Unit)? = null,
    ): SSLSocket {
        val expectedPin = ConnectionConfig.normalizeSha256(ep.certSha256)
        val isPinned = expectedPin.length == 64
        val tm: X509TrustManager = if (isPinned) {
            object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    if (chain.isEmpty()) throw CertificateException("Empty server certificate chain")
                    if (!PinnedTlsClientFactory.matchesPinnedFingerprint(chain[0].encoded, expectedPin)) {
                        throw CertificateException("Server certificate SHA-256 mismatch")
                    }
                }
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
        } else {
            PinnedTlsClientFactory.defaultSystemTrustManager()
        }
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf<TrustManager>(tm), random)
        val sock = ctx.socketFactory.createSocket() as SSLSocket
        try {
            onSocketCreated?.invoke(sock)
            val sni = ep.sni.trim()
            val params = sock.sslParameters
            var paramsModified = false
            if (!isPinned) {
                params.endpointIdentificationAlgorithm = "HTTPS"
                paramsModified = true
            }
            if (sni.isNotEmpty()) {
                params.serverNames = listOf(SNIHostName(sni))
                paramsModified = true
            }
            if (paramsModified) {
                sock.sslParameters = params
            }
            sock.connect(InetSocketAddress(host, port), 8000)
            sock.soTimeout = HANDSHAKE_TIMEOUT_MS
            sock.startHandshake()
            return sock
        } catch (t: Throwable) {
            try {
                sock.close()
            } catch (_: Exception) {
            }
            throw t
        }
    }

    private fun writeFrameDirect(output: OutputStream, frameType: Int, payload: ByteArray) {
        val encoded = CatLinkRelayCrypto.encodeWireFrame(frameType, payload)
        output.write(encoded)
        output.flush()
    }

    private fun sendFrame(frameType: Int, payload: ByteArray) {
        val out = outStream ?: throw IllegalStateException("Socket not connected")
        val encoded = CatLinkRelayCrypto.encodeWireFrame(frameType, payload)
        try {
            synchronized(writeLock) {
                out.write(encoded)
                out.flush()
            }
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            CatLinkDiagLogger.log(
                "WARN",
                "Relay5G",
                "sendFrame(0x${frameType.toString(16)}) failed: ${t.javaClass.simpleName}: ${t.message ?: "write_error"}"
            )
            closeActiveSocket("send_frame_failed")
            throw t
        }
    }

    private fun readFrame(input: DataInputStream): Pair<Int, ByteArray> {
        val frameType = input.readUnsignedByte()
        val len = input.readInt()
        if (len < 0 || len > 16 * 1024 * 1024) {
            throw IllegalStateException("Invalid frame length: $len")
        }
        val buf = ByteArray(len)
        input.readFully(buf)
        return frameType to buf
    }

    private fun inflateZlibBase64(b64: String): String {
        val compressed = Base64.decode(b64, Base64.DEFAULT)
        val inflated = CatLinkRelayCrypto.inflateBounded(compressed, nowrap = false, maxOutputBytes = 4 * 1024 * 1024)
        return String(inflated, Charsets.UTF_8)
    }

    enum class RevokedEnvelopeDecision {
        ALLOW_FULL,
        ALLOW_READONLY_HISTORY,
        DROP,
    }

    companion object {
        internal fun extractAllowedEmptyCategories(rawArray: JSONArray?): List<String> {
            if (rawArray == null || rawArray.length() == 0) return emptyList()
            val out = ArrayList<String>(rawArray.length())
            for (i in 0 until rawArray.length()) {
                val item = rawArray.optString(i, "").trim()
                if (item == "custom_stickers" || item == "entity_avatars") {
                    out.add(item)
                }
            }
            return out
        }

        internal fun verifyAndExtractAvatarSyncItems(
            authToken: String,
            updatedAtMs: Long,
            rawBody: String,
            proofProvided: String,
        ): JSONArray? {
            if (authToken.isBlank() || updatedAtMs <= 0L || proofProvided.isBlank()) return null
            if (rawBody.isBlank() || rawBody.toByteArray(Charsets.UTF_8).size > 512 * 1024) return null
            val bodyObj = try {
                JSONObject(rawBody)
            } catch (_: Exception) {
                return null
            }
            val rawItems = bodyObj.optJSONArray("items") ?: return null
            val len = rawItems.length()
            if (len <= 0 || len > 32) return null

            val proofItems = ArrayList<Map<String, Any?>>(len)
            val verifiedItems = JSONArray()
            for (i in 0 until len) {
                val it = rawItems.optJSONObject(i) ?: return null
                val entityId = it.optString("entity_id", "").trim()
                if (entityId.isEmpty() || entityId.length > 256) return null
                val deleted = it.optBoolean("deleted", false)
                val itemTs = it.optLong("updated_at_ms", 0L)
                if (itemTs <= 0L) return null

                val cleanDataUrl: String
                val cleanSha256: String
                val cleanBytes: Int
                if (deleted) {
                    cleanDataUrl = ""
                    cleanSha256 = ""
                    cleanBytes = 0
                } else {
                    cleanDataUrl = it.optString("data_url", "").trim()
                    if (!cleanDataUrl.startsWith("data:image/")) return null
                    val rawBytes = cleanDataUrl.toByteArray(Charsets.UTF_8)
                    if (rawBytes.isEmpty() || rawBytes.size > 32 * 1024) return null
                    val declaredBytes = it.optInt("bytes", -1)
                    if (declaredBytes != rawBytes.size) return null
                    val declaredSha = it.optString("sha256", "").trim().lowercase(Locale.ROOT)
                    val actualSha = CatLinkRelayCrypto.sha256Hex(rawBytes).lowercase(Locale.ROOT)
                    if (declaredSha != actualSha) return null
                    cleanSha256 = actualSha
                    cleanBytes = rawBytes.size
                }

                proofItems.add(
                    mapOf(
                        "entity_id" to entityId,
                        "sha256" to cleanSha256,
                        "bytes" to cleanBytes,
                        "updated_at_ms" to itemTs,
                        "deleted" to deleted,
                    )
                )
                val outItem = JSONObject()
                    .put("entity_id", entityId)
                    .put("updated_at_ms", itemTs)
                    .put("sha256", cleanSha256)
                    .put("bytes", cleanBytes)
                    .put("deleted", deleted)
                if (!deleted) {
                    outItem.put("data_url", cleanDataUrl)
                }
                verifiedItems.put(outItem)
            }

            val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
                authToken = authToken,
                op = "catlink_avatar_sync",
                entityId = "avatars",
                versionToken = updatedAtMs.toString(),
                payloadFields = mapOf("items" to proofItems),
            )
            if (!CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expectedV2)) {
                return null
            }
            return verifiedItems
        }

        internal fun verifyProfileSyncProof(
            authToken: String,
            updatedAtMs: Long,
            profileJson: JSONObject,
            replaceFlag: Boolean,
            allowedEmptyCategories: List<String>,
            proofProvided: String,
        ): Boolean {
            if (authToken.isBlank() || updatedAtMs <= 0L || proofProvided.isBlank()) return false
            val payloadFields = LinkedHashMap<String, Any?>()
            payloadFields["profile"] = profileJson
            payloadFields["replace"] = replaceFlag
            if (allowedEmptyCategories.isNotEmpty()) {
                payloadFields["allowed_empty_categories"] = allowedEmptyCategories
            }
            val expectedV2 = CatLinkRelayCrypto.computeSyncProofV2(
                authToken = authToken,
                op = "catlink_profile_sync",
                entityId = "profile",
                versionToken = updatedAtMs.toString(),
                payloadFields = payloadFields,
            )
            return CatLinkRelayCrypto.constantTimeHexEquals(proofProvided, expectedV2)
        }
        internal fun buildCleanRelayMessageJson(
            msgId: String,
            dedupeKey: String,
            targetEntity: String,
            fromPeer: String,
            fromMachine: String,
            originKind: String,
            createdAtMs: Long,
            op: String,
            payloadObj: JSONObject,
            metaOverride: JSONObject? = null,
        ): JSONObject {
            fun extractCleanStringField(obj: JSONObject?, key: String): String {
                if (obj == null || !obj.has(key) || obj.isNull(key)) return ""
                val rawVal = obj.opt(key)
                if (rawVal !is String) return ""
                return rawVal.trim()
            }
            fun extractCleanIdField(obj: JSONObject?, key: String): String {
                val s = extractCleanStringField(obj, key)
                if (s.isEmpty()) return ""
                val low = s.lowercase()
                if (low == "null" || low == "undefined") return ""
                return s
            }

            val metaObj = metaOverride ?: (payloadObj.optJSONObject("meta") ?: JSONObject())
            val rawReply = extractCleanIdField(payloadObj, "in_reply_to")
            val fallbackReply = if (rawReply.isEmpty()) {
                extractCleanIdField(metaObj.optJSONObject("reply_preview"), "msg_id")
            } else {
                ""
            }
            val resolvedReply = rawReply.ifEmpty { fallbackReply }
            val sourceVal = extractCleanStringField(payloadObj, "source").ifEmpty { fromPeer }
            val recipientsArr = JSONArray()
            val rawRecipients = payloadObj.optJSONArray("recipients")
            if (rawRecipients != null) {
                for (i in 0 until rawRecipients.length()) {
                    val item = rawRecipients.opt(i)
                    if (item is String && item.trim().isNotEmpty()) {
                        recipientsArr.put(item.trim())
                    }
                }
            }
            val cleanBody = extractCleanStringField(payloadObj, "body")
                .ifEmpty {
                    val rawBody = if (payloadObj.has("body") && !payloadObj.isNull("body")) {
                        payloadObj.opt("body") as? String ?: ""
                    } else {
                        ""
                    }
                    rawBody
                }

            val clean = JSONObject()
                .put("msg_id", msgId)
                .put("dedupe_key", dedupeKey.ifBlank { msgId })
                .put("target_entity", targetEntity)
                .put("from_peer", fromPeer)
                .put("from_machine", fromMachine)
                .put("origin_kind", originKind)
                .put("created_at_ms", createdAtMs)
                .put("op", op)
                .put("source", sourceVal)
                .put("recipients", recipientsArr)
                .put("in_reply_to", if (resolvedReply.isNotEmpty()) resolvedReply else JSONObject.NULL)
                .put("body", cleanBody)
                .put("meta", metaObj)
                .put("bundle_ref", payloadObj.opt("bundle_ref") ?: JSONObject.NULL)
                .put("sender_display", payloadObj.optJSONObject("sender_display") ?: JSONObject().put("title", fromPeer))
                .put("states", JSONArray())

            if (payloadObj.has("floor_number") && !payloadObj.isNull("floor_number")) {
                val rawFloor = payloadObj.opt("floor_number")
                val parsedFloor = when (rawFloor) {
                    is Number -> rawFloor.toInt()
                    is String -> rawFloor.trim().toIntOrNull()
                    else -> null
                }
                if (parsedFloor != null && parsedFloor > 0) {
                    clean.put("floor_number", parsedFloor)
                }
            }
            return clean
        }

        internal fun evaluateRevokedDeviceEnvelope(
            revokedAtMs: Long?,
            createdAtMs: Long,
            originKind: String,
            op: String? = null,
        ): RevokedEnvelopeDecision {
            if (revokedAtMs == null) return RevokedEnvelopeDecision.ALLOW_FULL
            if (revokedAtMs <= 0L) return RevokedEnvelopeDecision.DROP
            val cutoffMs = revokedAtMs - io.github.jurybu.catlink.social.LogicalArrayCodec.REVOKED_DEVICE_HISTORY_SKEW_MS
            if (createdAtMs <= 0L || createdAtMs >= cutoffMs) {
                return RevokedEnvelopeDecision.DROP
            }
            if (originKind == "system_control") return RevokedEnvelopeDecision.DROP
            if (!op.isNullOrBlank() && op.startsWith("catlink_")) return RevokedEnvelopeDecision.DROP
            return RevokedEnvelopeDecision.ALLOW_READONLY_HISTORY
        }

        internal fun computeExportBundleTimeoutMs(expectedBytes: Long, isThumb: Boolean = false): Long {
            if (isThumb) return 15_000L
            val safeBytes = expectedBytes.coerceAtLeast(0L)
            if (safeBytes in 1L..(1L * 1024L * 1024L)) return 22_000L
            if (safeBytes in 1L..(4L * 1024L * 1024L)) return 35_000L
            if (safeBytes in 1L..(16L * 1024L * 1024L)) return 55_000L
            if (safeBytes == 0L) return 60_000L
            val extraSteps = ((safeBytes - 16L * 1024L * 1024L) + (16L * 1024L * 1024L - 1L)) / (16L * 1024L * 1024L)
            return (55_000L + extraSteps * 10_000L).coerceAtMost(75_000L)
        }

        private const val PROTOCOL_VERSION = "CAT-RELAY-V1"
        private const val DEFAULT_GATEWAY_PEER_ID = "P_dev_catlink_bridge"
        private const val DEFAULT_BUNDLE_TTL_SEC = 21_600
        private const val INLINE_MAX_BYTES = 1_200_000
        private const val MAX_INLINE_DECODED_BYTES = 4 * 1024 * 1024
        private const val BUNDLE_WIRE_CHUNK_BYTES = 65_536
        private const val MAX_CBIN_BUNDLE_BYTES = 66L * 1024L * 1024L
        private const val MAX_CONCURRENT_BUNDLE_TRANSFERS = 6
        private const val BUNDLE_SEMAPHORE_ACQUIRE_TIMEOUT_SEC = 30L
        private const val BUNDLE_UPLOAD_INIT_TIMEOUT_MS = 15_000L
        private const val MULTI_PEER_FALLBACK_HOP_TIMEOUT_MS = 7_000L
        private const val EMPTY_CLOUD_PROBE_DELAY_MS = 3_500L
        private const val DOWNLOAD_QUEUE_ENQUEUE_TIMEOUT_MS = 15_000L
        private const val HANDSHAKE_TIMEOUT_MS = 10_000
        private const val INITIAL_BACKOFF_MS = 1000L
        private const val MAX_DEVICE_PRIVACY_CACHE_SIZE = 128
        private const val MAX_DEVICE_PRESENCE_BYTES = 32 * 1024
        private const val DEVICE_PRESENCE_TIMESTAMP_WINDOW_MS = 5L * 60L * 1000L

        private const val FRAME_SERVER_HELLO = 0x01
        private const val FRAME_CLIENT_AUTH = 0x02
        private const val FRAME_AUTH_OK = 0x03
        private const val FRAME_TOPOLOGY_UPDATE = 0x04
        private const val FRAME_DRAIN_NOTICE = 0x05
        private const val FRAME_PING = 0x06
        private const val FRAME_PONG = 0x07
        private const val FRAME_PEER_PRESENCE = 0x08
        private const val FRAME_RELAY_ENVELOPE = 0x10
        private const val FRAME_STATE_TRACK_UPDATE = 0x12
        private const val FRAME_BUNDLE_UPLOAD_INIT = 0x20
        private const val FRAME_BUNDLE_CHUNK = 0x21
        private const val FRAME_BUNDLE_COMPLETE = 0x22
        private const val FRAME_BUNDLE_DOWNLOAD_REQ = 0x23
        private const val FRAME_BUNDLE_DOWNLOAD_RES = 0x24
        private const val FRAME_BUNDLE_RELEASE_ACK = 0x25
        private const val FRAME_PUBLIC_TOPOLOGY_UPDATE = 0x54
        private const val FRAME_DOMAIN_TOPOLOGY_UPDATE = 0x62
        private const val FRAME_ERROR_FRAME = 0x7f
    }
}
