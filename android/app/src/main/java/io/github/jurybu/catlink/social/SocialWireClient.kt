package io.github.jurybu.catlink.social

import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.CatLinkNativeHelpers
import io.github.jurybu.catlink.CatLinkRelayCrypto
import io.github.jurybu.catlink.ConnectionConfig
import io.github.jurybu.catlink.PinnedTlsClientFactory
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.SocketTimeoutException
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

data class SocialAuthCredentials(
    val authMode: String, // "user_ed25519_v2" | "owner_dual_v2" | "tenant_ed25519_v3"
    val clusterSecret: String = "",
    val ownerPeerId: String = "",
    val uid: String,
    val deviceId: String,
    val deviceEd25519Seed: ByteArray,
    val accountEd25519Seed: ByteArray,
    val deviceCert: DeviceCert,
    val accountCertJson: JSONObject? = null,
    val admissionCardB64: String? = null,
    val deviceEnrollToken: String? = null,
    val recoveryEnroll: Boolean = false,
    val pinnedTopologyEd25519PkHex: String = "",
    val domainId: String = "",
    val accessPassUri: String? = null,
    val tenantGrantCertJson: JSONObject? = null,
    val domainOperatorCertJson: JSONObject? = null,
)

data class UploadedSocialBundle(
    val bundleId: String,
    val nodeId: String,
    val plainSha256: String,
    val bundleSha256: String,
    val plainTotalBytes: Long,
    val totalWireBytes: Long,
)

interface SocialWireListener {
    fun onAuthSucceeded(nodeId: String, authOk: JSONObject)
    fun onAuthFatalError(nodeId: String, code: String, message: String)
    fun onConnectionChanged(connectedNodeIds: List<String>)
    fun onPublicTopologyUpdated(
        relays: List<SocialRelayEndpoint>,
        epoch: Long = 0L,
        drainingNodeIds: Set<String> = emptySet(),
    )
    fun onClusterManifestReceived(nodeId: String, manifest: JSONObject) {}
    fun onTopologyPkPinned(pkHex: String)
    fun knownPinnedCertSha256s(): Set<String>
    fun onEnvelopeReceived(nodeId: String, envelope: JSONObject)
    fun onStateTrackReceived(nodeId: String, stateUpdate: JSONObject)
    fun onPeerPresenceReceived(nodeId: String, presence: JSONObject)
    fun onSocialEventReceived(nodeId: String, event: String, data: JSONObject)
    fun onDomainTopologyUpdated(nodeId: String, topology: JSONObject) {}
    fun onDomainEventReceived(nodeId: String, event: String, data: JSONObject) {}
    fun buildRangeSyncSummary(entities: List<String>, retentionMs: Long): SocialRangeSyncSummary
    fun listSocialSyncEntities(): List<String>
}

/**
 * Multi-cloud CRLY\x02 (:443) persistent encrypted wire client for CatLink v0.7.0 social engine.
 *
 * - Supports both pure friend mode (`user_ed25519_v2`, zero `cluster_secret`) and owner dual-domain
 *   mode (`owner_dual_v2`) across all ACTIVE cloud nodes simultaneously.
 * - Uses [PinnedTlsClientFactory] SHA-256 leaf pinning + SNI injection (`catrelay-v1.internal`).
 * - 零唤醒锁设计：按前后台状态动态调整心跳间隔（前台 25s / 后台 60s）。
 */
class SocialWireClient(
    private val credentialsProvider: () -> SocialAuthCredentials?,
    private val listener: SocialWireListener,
) {
    private sealed class DownloadChunkEvent {
        class Chunk(val header: JSONObject, val data: ByteArray) : DownloadChunkEvent()
        class Failure(val error: Throwable) : DownloadChunkEvent()
    }

    private class BundleDownloadSession(
        val reqId: String,
        val bundleId: String,
    ) {
        val queue = LinkedBlockingQueue<DownloadChunkEvent>(512)
        private val bufferedBytes = AtomicLong(0L)
        private val closed = AtomicBoolean(false)

        fun enqueueChunk(header: JSONObject, data: ByteArray) {
            if (closed.get()) return
            val chunkLen = data.size.toLong()
            val nextBuffered = bufferedBytes.addAndGet(chunkLen)
            if (nextBuffered > MAX_DOWNLOAD_QUEUE_BYTES) {
                bufferedBytes.addAndGet(-chunkLen)
                fail(IOException("下载分片缓冲溢出，已中止该附件下载以保护实时通道"))
                return
            }
            val ev = DownloadChunkEvent.Chunk(header, data)
            if (!queue.offer(ev)) {
                bufferedBytes.addAndGet(-chunkLen)
                fail(IOException("下载分片队列已满，已中止该附件下载以保护实时通道"))
            }
        }

        fun onChunkConsumed(sizeBytes: Int) {
            if (sizeBytes > 0) {
                bufferedBytes.addAndGet(-sizeBytes.toLong())
            }
        }

        fun fail(err: Throwable) {
            if (!closed.compareAndSet(false, true)) return
            queue.clear()
            bufferedBytes.set(0L)
            queue.offer(DownloadChunkEvent.Failure(err))
        }

        fun close() {
            closed.set(true)
            queue.clear()
            bufferedBytes.set(0L)
        }
    }

    private inner class NodeSession(
        @Volatile var endpoint: SocialRelayEndpoint,
    ) {
        val nodeKey: String = endpoint.nodeId
        val active = AtomicBoolean(true)
        val connected = AtomicBoolean(false)
        val reconnectRequested = AtomicBoolean(false)
        val ioThreadRef = AtomicReference<Thread?>(null)
        val writeLock = Any()

        @Volatile var socket: SSLSocket? = null
        @Volatile var outStream: OutputStream? = null
        @Volatile var serverNodeId: String = endpoint.nodeId
        @Volatile var serverDomainId: String = ""
        @Volatile var topologyEd25519PkHex: String = ""
        @Volatile var lastAcceptedTopologyEpoch: Long = 0L
        @Volatile var socialRetentionMs: Long = 14L * 86_400_000L

        val lastPongAtMs = AtomicLong(0L)
        val lastPingSentAtMs = AtomicLong(0L)
        val lastRttMs = AtomicLong(100L)
        val pendingControls = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingDomainControls = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingAcks = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingSubAcks = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingRangeSync = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingBundleOps = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingBundleOpsById = ConcurrentHashMap<String, CompletableFuture<JSONObject>>()
        val pendingDownloads = ConcurrentHashMap<String, BundleDownloadSession>()
        val activeUploadAborts = ConcurrentHashMap<String, AtomicReference<Throwable?>>()
        val rangeSyncRunning = AtomicBoolean(false)

        fun startThread() {
            val t = Thread({ runLoop() }, "catlink-social-wire-$nodeKey").apply {
                isDaemon = true
            }
            ioThreadRef.set(t)
            t.start()
        }

        fun forceReconnect(reason: String) {
            if (!active.get()) return
            reconnectRequested.set(true)
            closeSocket("force:$reason")
            ioThreadRef.get()?.interrupt()
        }

        fun stop() {
            active.set(false)
            reconnectRequested.set(false)
            closeSocket("stop")
            failAllInflight(IllegalStateException("社交云节点连接已关闭 ($nodeKey)"))
            ioThreadRef.get()?.interrupt()
        }

        fun closeSocket(reason: String) {
            val wasConn = connected.getAndSet(false)
            val old = socket
            socket = null
            outStream = null
            if (wasConn) {
                notifyConnectionStateChanged()
            }
            if (old != null) {
                try {
                    old.close()
                } catch (_: Exception) {
                }
            }
            if (wasConn) {
                CatLinkDiagLogger.log("INFO", "SocialWire", "Node $nodeKey closed: $reason")
            }
        }

        fun failAllInflight(err: Throwable) {
            pendingControls.values.forEach { it.completeExceptionally(err) }
            pendingControls.clear()
            pendingDomainControls.values.forEach { it.completeExceptionally(err) }
            pendingDomainControls.clear()
            pendingAcks.values.forEach { it.completeExceptionally(err) }
            pendingAcks.clear()
            pendingSubAcks.values.forEach { it.completeExceptionally(err) }
            pendingSubAcks.clear()
            pendingRangeSync.values.forEach { it.completeExceptionally(err) }
            pendingRangeSync.clear()
            pendingBundleOps.values.forEach { it.completeExceptionally(err) }
            pendingBundleOps.clear()
            pendingBundleOpsById.values.forEach { it.completeExceptionally(err) }
            pendingBundleOpsById.clear()
            pendingDownloads.values.forEach { it.fail(err) }
            pendingDownloads.clear()
            activeUploadAborts.values.forEach { it.compareAndSet(null, err) }
        }

        fun sendFrame(frameType: Int, payload: ByteArray) {
            val out = outStream ?: throw IllegalStateException("节点 $nodeKey 尚未连接")
            val encoded = CatLinkRelayCrypto.encodeWireFrame(frameType, payload)
            try {
                synchronized(writeLock) {
                    out.write(encoded)
                    out.flush()
                }
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                closeSocket("write_err:${t.javaClass.simpleName}")
                throw t
            }
        }

        fun sendPingIfDue(nowMs: Long, timing: CatLinkNativeHelpers.HeartbeatTiming) {
            if (!connected.get()) return
            val lastPong = lastPongAtMs.get()
            if (lastPong > 0L && nowMs - lastPong > timing.pongTimeoutMs) {
                CatLinkDiagLogger.log("WARN", "SocialWire", "Node $nodeKey PONG timeout, reconnecting")
                closeSocket("pong_timeout")
                return
            }
            val lastPing = lastPingSentAtMs.get()
            val elapsed = if (lastPing > 0L) nowMs - lastPing else timing.pingIntervalMs
            if (elapsed >= timing.pingIntervalMs - 500L) {
                try {
                    val ping = JSONObject()
                        .put("seq", pingSeq.incrementAndGet())
                        .put("client_ts_ms", nowMs)
                        .toString()
                    sendFrame(FRAME_PING, ping.toByteArray(Charsets.UTF_8))
                    lastPingSentAtMs.set(nowMs)
                } catch (_: Throwable) {
                }
            }
        }

        @Volatile
        private var forcedWindowStartMs: Long = 0L

        @Volatile
        private var forcedBurstCount: Int = 0

        private fun computeForcedSleepMs(fallbackBackoffMs: Long): Long {
            val now = System.currentTimeMillis()
            if (now - forcedWindowStartMs > 15_000L) {
                forcedWindowStartMs = now
                forcedBurstCount = 1
                return 200L
            }
            forcedBurstCount += 1
            // Storm-breaker: if forced reconnect happens >= 3 times within 15s,
            // fall back to exponential backoff so a bug or flapping topology can NEVER drain battery.
            return if (forcedBurstCount >= 3) {
                fallbackBackoffMs.coerceAtLeast(2_000L)
            } else {
                200L
            }
        }

        private fun runLoop() {
            var backoffMs = INITIAL_BACKOFF_MS
            try {
                while (running.get() && active.get()) {
                    if (pausedNoNetwork.get()) {
                        try {
                            Thread.sleep(2_000L)
                        } catch (_: InterruptedException) {
                            Thread.interrupted()
                        }
                        continue
                    }
                    if (reconnectRequested.compareAndSet(true, false)) {
                        backoffMs = INITIAL_BACKOFF_MS
                    }
                    Thread.interrupted()

                    val creds = credentialsProvider()
                    if (creds == null) {
                        try {
                            Thread.sleep(2_000L)
                        } catch (_: InterruptedException) {
                            Thread.interrupted()
                        }
                        continue
                    }

                    val ep = endpoint
                    var currentSock: SSLSocket? = null
                    try {
                        val sock = openPinnedSocket(ep) { created ->
                            currentSock = created
                            socket = created
                        }
                        currentSock = sock
                        socket = sock
                        if (!running.get() || !active.get()) throw IOException("stopped")

                        val input = DataInputStream(BufferedInputStream(sock.inputStream, WIRE_BUF_BYTES))
                        val output = sock.outputStream
                        outStream = output

                        val authOk = performV2Handshake(input, output, creds)
                        if (!running.get() || !active.get()) throw IOException("stopped")

                        val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
                        sock.soTimeout = timing.readIdleTimeoutMs
                        val now = System.currentTimeMillis()
                        lastPongAtMs.set(now)
                        lastPingSentAtMs.set(now)

                        connected.set(true)
                        backoffMs = INITIAL_BACKOFF_MS
                        CatLinkDiagLogger.log("INFO", "SocialWire", "Connected CRLY\\x02 node=$serverNodeId mode=${creds.authMode}")
                        notifyConnectionStateChanged()
                        listener.onAuthSucceeded(serverNodeId, authOk)

                        // In owner_dual_v2 mode, handle signed ClusterManifest carried in AUTH_OK
                        if (creds.clusterSecret.isNotBlank()) {
                            authOk.optJSONObject("manifest")?.let { mf ->
                                listener.onClusterManifestReceived(serverNodeId, mf)
                            }
                        }

                        // Parse & verify public_topology if provided
                        authOk.optJSONObject("public_topology")?.let { handlePublicTopology(it) }

                        // Trigger non-blocking 14-day RangeSync for social entities
                        scheduleRangeSync(this)

                        // Frame read loop
                        while (running.get() && active.get()) {
                            val (fType, fPayload) = try {
                                readFrame(input)
                            } catch (ste: SocketTimeoutException) {
                                val curTiming = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
                                val sincePong = System.currentTimeMillis() - lastPongAtMs.get()
                                if (running.get() && active.get() && sincePong < curTiming.pongTimeoutMs) {
                                    try {
                                        sock.soTimeout = curTiming.readIdleTimeoutMs
                                    } catch (_: Exception) {
                                    }
                                    continue
                                }
                                throw ste
                            }
                            handleIncomingFrame(fType, fPayload)
                        }
                    } catch (fatal: FatalSocialAuthException) {
                        connected.set(false)
                        closeSocket("auth_fatal:${fatal.code}")
                        failAllInflight(fatal)
                        listener.onAuthFatalError(nodeKey, fatal.code, fatal.message ?: fatal.code)
                        if (fatal.code == "DEVICE_REVOKED" || fatal.code == "ACCOUNT_REVOKED") {
                            active.set(false)
                            break
                        }
                        try {
                            Thread.sleep(backoffMs.coerceAtLeast(5_000L))
                        } catch (_: InterruptedException) {
                            if (!running.get() || !active.get()) break
                        }
                        backoffMs = CatLinkNativeHelpers.computeReconnectBackoffMs(backoffMs, backgroundPowerSave)
                    } catch (t: Throwable) {
                        if (t is OutOfMemoryError) throw t
                        val wasConn = connected.getAndSet(false)
                        closeSocket("io_err:${t.javaClass.simpleName}")
                        if (currentSock != null) {
                            try {
                                currentSock?.close()
                            } catch (_: Exception) {
                            }
                        }
                        failAllInflight(IllegalStateException("社交节点 $nodeKey 断开: ${t.message ?: "disconnected"}", t))
                        if (wasConn) notifyConnectionStateChanged()
                        if (!running.get() || !active.get()) break

                        val forced = reconnectRequested.compareAndSet(true, false)
                        Thread.interrupted()
                        CatLinkDiagLogger.log(
                            "WARN",
                            "SocialWire",
                            "Node $nodeKey disconnected (forced=$forced): ${t.javaClass.simpleName}: ${t.message ?: "err"}"
                        )
                        val sleepMs = if (forced) computeForcedSleepMs(backoffMs) else backoffMs
                        if (forced && sleepMs <= 200L) {
                            backoffMs = INITIAL_BACKOFF_MS
                        } else if (forced) {
                            backoffMs = CatLinkNativeHelpers.computeReconnectBackoffMs(backoffMs, backgroundPowerSave)
                        }
                        try {
                            Thread.sleep(sleepMs)
                        } catch (_: InterruptedException) {
                            if (!running.get() || !active.get()) break
                            reconnectRequested.set(false)
                            backoffMs = INITIAL_BACKOFF_MS
                            continue
                        }
                        if (!forced) {
                            backoffMs = CatLinkNativeHelpers.computeReconnectBackoffMs(backoffMs, backgroundPowerSave)
                        }
                    } finally {
                        try {
                            currentSock?.close()
                        } catch (_: Exception) {
                        }
                    }
                }
            } finally {
                ioThreadRef.compareAndSet(Thread.currentThread(), null)
            }
        }

        private fun performV2Handshake(
            input: DataInputStream,
            output: OutputStream,
            creds: SocialAuthCredentials,
        ): JSONObject {
            // 1. Send CRLY\x02 preface
            synchronized(writeLock) {
                output.write(SocialCrypto.WIRE_PREFACE_V2)
                output.flush()
            }

            // 2. Read 0x01 SERVER_HELLO
            val (helloType, helloBytes) = readFrame(input)
            if (helloType == FRAME_ERROR_FRAME) {
                val err = JSONObject(String(helloBytes, Charsets.UTF_8))
                throw FatalSocialAuthException(
                    LogicalArrayCodec.optCleanString(err, "code").ifBlank { "HANDSHAKE_ERROR" },
                    LogicalArrayCodec.optCleanString(err, "message").ifBlank { "Server rejected handshake" },
                )
            }
            if (helloType != FRAME_SERVER_HELLO) {
                throw IllegalStateException("Expected SERVER_HELLO (0x01), got 0x${helloType.toString(16)}")
            }
            val hello = JSONObject(String(helloBytes, Charsets.UTF_8))
            val challenge = hello.getString("challenge")
            val helloNodeId = LogicalArrayCodec.optCleanString(hello, "node_id")
            if (helloNodeId.isNotEmpty()) serverNodeId = helloNodeId
            val helloDomainId = LogicalArrayCodec.optCleanString(hello, "domain_id")
            if (helloDomainId.isNotEmpty()) serverDomainId = helloDomainId
            val helloTopoPk = LogicalArrayCodec.optCleanString(hello, "topology_ed25519_pk").lowercase(Locale.ROOT)
            val authorityTopoPk = if (creds.clusterSecret.isNotBlank()) {
                SocialCrypto.deriveClusterAuthorityKeys(creds.clusterSecret).topologyEdPkHex
            } else {
                ""
            }
            val pinnedTopoPk = creds.pinnedTopologyEd25519PkHex.trim().lowercase(Locale.ROOT)
            when {
                SocialCrypto.isHexExact(authorityTopoPk, 32) -> {
                    topologyEd25519PkHex = authorityTopoPk
                    if (helloTopoPk.isNotEmpty() && helloTopoPk != authorityTopoPk) {
                        CatLinkDiagLogger.log("WARN", "SocialWire", "Ignoring mismatched SERVER_HELLO topology_ed25519_pk on $serverNodeId")
                    }
                }
                SocialCrypto.isHexExact(pinnedTopoPk, 32) -> {
                    topologyEd25519PkHex = pinnedTopoPk
                    if (helloTopoPk.isNotEmpty() && helloTopoPk != pinnedTopoPk) {
                        CatLinkDiagLogger.log("WARN", "SocialWire", "Ignoring SERVER_HELLO topology_ed25519_pk that differs from pinned key on $serverNodeId")
                    }
                }
                SocialCrypto.isHexExact(helloTopoPk, 32) -> {
                    topologyEd25519PkHex = helloTopoPk
                    listener.onTopologyPkPinned(helloTopoPk)
                }
                else -> {
                    topologyEd25519PkHex = ""
                }
            }
            hello.optJSONObject("limits")?.optLong("social_retention_ms", 0L)?.takeIf { it > 0L }?.let {
                socialRetentionMs = it
            }

            // 3. Build and send 0x02 CLIENT_AUTH (v2 / v3)
            val tsMs = System.currentTimeMillis()
            val effectiveDomainId = creds.domainId.trim().ifBlank { serverDomainId }
            val useAuthV3 = creds.authMode == "tenant_ed25519_v3" && effectiveDomainId.isNotEmpty()
            val passOrGrantId = when {
                !creds.accessPassUri.isNullOrBlank() -> try {
                    LogicalArrayCodec.decodeArrayAccessPassA1(creds.accessPassUri).passId
                } catch (_: Throwable) {
                    ""
                }
                creds.tenantGrantCertJson != null -> LogicalArrayCodec.optCleanString(creds.tenantGrantCertJson, "grant_id")
                else -> ""
            }
            val enrollTokenSha256 = creds.deviceEnrollToken?.trim()?.takeIf { it.isNotEmpty() }?.let {
                CatLinkRelayCrypto.sha256Hex(it.toByteArray(Charsets.UTF_8))
            }.orEmpty()
            val deviceSigHex = if (useAuthV3) {
                LogicalArrayCodec.signAuthV3(
                    deviceEd25519Seed32 = creds.deviceEd25519Seed,
                    params = AuthV3SignParams(
                        challenge = challenge,
                        nodeId = serverNodeId,
                        certSha256 = ConnectionConfig.normalizeSha256(endpoint.certSha256),
                        domainId = effectiveDomainId,
                        uid = creds.uid,
                        deviceId = creds.deviceId,
                        authMode = creds.authMode,
                        passOrGrantId = passOrGrantId,
                        enrollTokenSha256 = enrollTokenSha256,
                        timestampMs = tsMs,
                    ),
                )
            } else {
                SocialCrypto.signAuthV2User(
                    deviceEd25519Seed = creds.deviceEd25519Seed,
                    challenge = challenge,
                    uid = creds.uid,
                    deviceId = creds.deviceId,
                    timestampMs = tsMs,
                )
            }
            val authObj = JSONObject()
                .put("protocol", SocialCrypto.PROTOCOL_VERSION_V2)
                .put("auth_mode", creds.authMode)
                .put("timestamp_ms", tsMs)
                .put("device_cert", creds.deviceCert.toJson())
                .put("device_sig_hex", deviceSigHex)
                .put("auto_subscribe_authorized", true)
                .put("known_epoch", 0)
            if (useAuthV3) {
                authObj.put("auth_sig_version", 3)
                authObj.put("domain_id", effectiveDomainId)
            } else if (effectiveDomainId.isNotEmpty()) {
                authObj.put("domain_id", effectiveDomainId)
            }
            if (creds.domainOperatorCertJson != null) {
                authObj.put("operator_delegation_cert", creds.domainOperatorCertJson)
            }

            if (creds.authMode == "owner_dual_v2" && creds.clusterSecret.isNotBlank()) {
                val peerId = creds.ownerPeerId.ifBlank { "P_owner_android_s_${creds.deviceId.takeLast(6)}" }
                val machineId = "android"
                val role = "owner_app"
                val clusterHmac = SocialCrypto.computeAuthV2ClusterHmac(
                    clusterSecret = creds.clusterSecret,
                    challenge = challenge,
                    peerId = peerId,
                    machineId = machineId,
                    role = role,
                    timestampMs = tsMs,
                )
                authObj.put("peer_id", peerId)
                authObj.put("machine_id", machineId)
                authObj.put("role", role)
                authObj.put("cluster_hmac", clusterHmac)
            } else {
                authObj.put("peer_id", "${creds.uid}:${creds.deviceId}")
                authObj.put("machine_id", "android")
                authObj.put("role", if (creds.authMode == "tenant_ed25519_v3") "tenant_device" else "user_device")
                if (creds.accountCertJson != null) {
                    authObj.put("account_cert", creds.accountCertJson)
                }
                if (!creds.admissionCardB64.isNullOrBlank()) {
                    authObj.put("admission_card_b64", creds.admissionCardB64)
                }
                if (!creds.accessPassUri.isNullOrBlank()) {
                    authObj.put("access_pass_a1", creds.accessPassUri)
                }
                if (creds.tenantGrantCertJson != null) {
                    authObj.put("tenant_grant_cert", creds.tenantGrantCertJson)
                }
                if (!creds.deviceEnrollToken.isNullOrBlank()) {
                    authObj.put("device_enroll_token", creds.deviceEnrollToken)
                }
                if (creds.recoveryEnroll) {
                    authObj.put("recovery_enroll", true)
                    authObj.put(
                        "recovery_sig_hex",
                        SocialCrypto.signRecoveryEnroll(
                            accountEd25519Seed = creds.accountEd25519Seed,
                            challenge = challenge,
                            uid = creds.uid,
                            deviceId = creds.deviceId,
                            timestampMs = tsMs,
                        )
                    )
                }
            }

            val authPayload = authObj.toString().toByteArray(Charsets.UTF_8)
            if (authPayload.size > PRE_AUTH_MAX_FRAME_BYTES) {
                throw IllegalStateException("CLIENT_AUTH v2 exceeds 16 KiB cap (${authPayload.size}B)")
            }
            sendFrame(FRAME_CLIENT_AUTH, authPayload)

            // 4. Read 0x03 AUTH_OK
            val (okType, okBytes) = readFrame(input)
            if (okType == FRAME_ERROR_FRAME) {
                val err = JSONObject(String(okBytes, Charsets.UTF_8))
                throw FatalSocialAuthException(
                    LogicalArrayCodec.optCleanString(err, "code").ifBlank { "AUTH_REJECTED" },
                    LogicalArrayCodec.optCleanString(err, "message").ifBlank { "Authentication rejected" },
                )
            }
            if (okType != FRAME_AUTH_OK) {
                throw SecurityException("Expected AUTH_OK (0x03), got 0x${okType.toString(16)}")
            }
            val rawAuthOk = String(okBytes, Charsets.UTF_8)
            val authOk = if (rawAuthOk.contains("\"domain_context\"")) {
                LogicalArrayCodec.parseStrictJsonObject(rawAuthOk, LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 3)
            } else {
                JSONObject(rawAuthOk)
            }
            if (!authOk.optBoolean("ok", true)) {
                throw FatalSocialAuthException("AUTH_REJECTED", "AUTH_OK ok=false")
            }
            val confirmedNodeId = LogicalArrayCodec.optCleanString(authOk, "node_id")
            if (confirmedNodeId.isNotEmpty()) serverNodeId = confirmedNodeId
            return authOk
        }

        private fun handlePublicTopology(pubTopo: JSONObject): Boolean {
            val pkHex = topologyEd25519PkHex.trim().lowercase(Locale.ROOT)
            if (!SocialCrypto.isHexExact(pkHex, 32)) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "SocialWire",
                    "Rejected public_topology because no trusted 64-hex topology_ed25519_pk is pinned"
                )
                return false
            }
            if (!SocialCrypto.verifyPublicTopology(pubTopo, pkHex)) {
                CatLinkDiagLogger.log("WARN", "SocialWire", "Rejected public_topology with invalid Ed25519 signature")
                return false
            }
            val epoch = pubTopo.optLong("epoch", 0L)
            if (epoch <= 0L || epoch < lastAcceptedTopologyEpoch) {
                CatLinkDiagLogger.log("WARN", "SocialWire", "Rejected invalid/stale public_topology epoch=$epoch < $lastAcceptedTopologyEpoch")
                return false
            }
            val nodesArr = pubTopo.optJSONArray("nodes") ?: return false
            val activeRelays = ArrayList<SocialRelayEndpoint>()
            val drainingIds = LinkedHashSet<String>()
            for (i in 0 until nodesArr.length()) {
                val n = nodesArr.optJSONObject(i) ?: continue
                val nodeId = n.optString("node_id", "").trim()
                val state = n.optString("state", "ACTIVE").uppercase(Locale.ROOT)
                if (state == "DRAINING") {
                    if (nodeId.isNotEmpty()) drainingIds.add(nodeId)
                    continue
                }
                if (state != "ACTIVE") continue
                val cert = n.optString("cert_sha256", "").trim().lowercase(Locale.ROOT)
                val eps = n.optJSONArray("endpoints") ?: continue
                if (nodeId.isEmpty() || !SocialCrypto.isHexExact(cert, 32) || eps.length() == 0) continue
                val ep0 = LogicalArrayCodec.selectPreferredEndpointJson(eps) ?: continue
                val host = ep0.optString("host", "").trim()
                val port = ep0.optInt("port", 443)
                val sni = ep0.optString("servername", "").trim().ifBlank {
                    ep0.optString("sni", "").trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
                }
                if (host.isNotEmpty() && port in 1..65535) {
                    activeRelays.add(
                        SocialRelayEndpoint(
                            nodeId = nodeId,
                            host = host,
                            port = port,
                            certSha256 = cert,
                            sni = sni,
                        )
                    )
                }
            }
            if (activeRelays.isEmpty()) return false
            if (epoch > lastAcceptedTopologyEpoch) {
                lastAcceptedTopologyEpoch = epoch
            }
            listener.onPublicTopologyUpdated(activeRelays, epoch, drainingIds)
            updateRelays(activeRelays)
            return true
        }

        private fun handleIncomingFrame(frameType: Int, payload: ByteArray) {
            when (frameType) {
                FRAME_PING -> {
                    try {
                        val ping = JSONObject(String(payload, Charsets.UTF_8))
                        val pong = JSONObject()
                            .put("seq", ping.optLong("seq", 0L))
                            .put("client_ts_ms", ping.optLong("client_ts_ms", 0L))
                            .put("server_ts_ms", System.currentTimeMillis())
                            .put("node_state", "ACTIVE")
                            .put("free_bytes", 0L)
                        sendFrame(FRAME_PONG, pong.toString().toByteArray(Charsets.UTF_8))
                    } catch (_: Throwable) {
                    }
                }

                FRAME_PONG -> {
                    val now = System.currentTimeMillis()
                    lastPongAtMs.set(now)
                    try {
                        val pong = JSONObject(String(payload, Charsets.UTF_8))
                        val sentTs = pong.optLong("client_ts_ms", 0L)
                        if (sentTs in 1L..now) {
                            lastRttMs.set((now - sentTs).coerceAtLeast(1L))
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_TOPOLOGY_UPDATE -> {
                    try {
                        val creds = credentialsProvider()
                        if (creds != null && creds.clusterSecret.isNotBlank()) {
                            val raw = JSONObject(String(payload, Charsets.UTF_8))
                            val mf = raw.optJSONObject("manifest") ?: raw
                            listener.onClusterManifestReceived(serverNodeId, mf)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_PUBLIC_TOPOLOGY_UPDATE -> {
                    try {
                        handlePublicTopology(JSONObject(String(payload, Charsets.UTF_8)))
                    } catch (_: Throwable) {
                    }
                }

                FRAME_DRAIN_NOTICE -> {
                    try {
                        val notice = JSONObject(String(payload, Charsets.UTF_8))
                        val creds = credentialsProvider()
                        if (creds != null && creds.clusterSecret.isNotBlank()) {
                            notice.optJSONObject("manifest")?.let { mf ->
                                listener.onClusterManifestReceived(serverNodeId, mf)
                            }
                        }
                        val signedTopo = notice.optJSONObject("public_topology")
                        if (signedTopo != null && handlePublicTopology(signedTopo)) {
                            return
                        }
                        val repl = notice.optJSONArray("replacement_nodes") ?: return
                        val knownPinnedCerts = HashSet<String>()
                        for (c in listener.knownPinnedCertSha256s()) {
                            val norm = c.trim().lowercase(Locale.ROOT)
                            if (SocialCrypto.isHexExact(norm, 32)) knownPinnedCerts.add(norm)
                        }
                        for (s in sessions.values) {
                            val norm = s.endpoint.certSha256.trim().lowercase(Locale.ROOT)
                            if (SocialCrypto.isHexExact(norm, 32)) knownPinnedCerts.add(norm)
                        }
                        val trustedRelays = ArrayList<SocialRelayEndpoint>()
                        var droppedUntrusted = 0
                        for (i in 0 until repl.length()) {
                            val n = repl.optJSONObject(i) ?: continue
                            val nodeId = n.optString("node_id", "").trim()
                            val cert = n.optString("cert_sha256", "").trim().lowercase(Locale.ROOT)
                            if (!SocialCrypto.isHexExact(cert, 32) || !knownPinnedCerts.contains(cert)) {
                                droppedUntrusted++
                                continue
                            }
                            val eps = n.optJSONArray("endpoints") ?: continue
                            val ep0 = LogicalArrayCodec.selectPreferredEndpointJson(eps) ?: continue
                            val host = ep0.optString("host", "").trim()
                            val port = ep0.optInt("port", 443)
                            val sni = ep0.optString("servername", "").trim().ifBlank {
                                ep0.optString("sni", "").trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
                            }
                            if (nodeId.isNotEmpty() && host.isNotEmpty() && port in 1..65535) {
                                trustedRelays.add(SocialRelayEndpoint(nodeId, host, port, cert, sni))
                            }
                        }
                        if (droppedUntrusted > 0) {
                            CatLinkDiagLogger.log(
                                "WARN",
                                "SocialWire",
                                "Blocked $droppedUntrusted unpinned replacement_nodes in unsigned DRAIN_NOTICE"
                            )
                        }
                        if (trustedRelays.isNotEmpty()) {
                            // Never persist unsigned replacement nodes; only switch active connections to already-pinned certs
                            updateRelays(trustedRelays)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_PEER_PRESENCE -> {
                    try {
                        listener.onPeerPresenceReceived(serverNodeId, JSONObject(String(payload, Charsets.UTF_8)))
                    } catch (_: Throwable) {
                    }
                }

                FRAME_RELAY_ENVELOPE -> {
                    try {
                        val env = JSONObject(String(payload, Charsets.UTF_8))
                        val target = env.optString("target_entity", "")
                        if (isSocialEntity(target)) {
                            listener.onEnvelopeReceived(serverNodeId, env)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_ENVELOPE_ACK -> {
                    try {
                        val ack = JSONObject(String(payload, Charsets.UTF_8))
                        val reqId = ack.optString("req_id", "").trim()
                        if (reqId.isNotEmpty()) {
                            pendingAcks.remove(reqId)?.complete(ack)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_STATE_TRACK_UPDATE -> {
                    try {
                        val st = JSONObject(String(payload, Charsets.UTF_8))
                        if (isSocialEntity(st.optString("target_entity", ""))) {
                            listener.onStateTrackReceived(serverNodeId, st)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_RANGE_SYNC_RES -> {
                    try {
                        val res = JSONObject(String(payload, Charsets.UTF_8))
                        val reqId = res.optString("req_id", "").trim()
                        if (reqId.isNotEmpty()) {
                            pendingRangeSync.remove(reqId)?.complete(res)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_SOCIAL_RESULT -> {
                    try {
                        val res = JSONObject(String(payload, Charsets.UTF_8))
                        val reqId = res.optString("req_id", "").trim()
                        if (reqId.isNotEmpty()) {
                            pendingControls.remove(reqId)?.complete(res)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_SUBSCRIPTIONS_ACK -> {
                    try {
                        val ack = JSONObject(String(payload, Charsets.UTF_8))
                        val reqId = ack.optString("req_id", "").trim()
                        if (reqId.isNotEmpty()) {
                            pendingSubAcks.remove(reqId)?.complete(ack)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_SOCIAL_EVENT -> {
                    try {
                        val evObj = JSONObject(String(payload, Charsets.UTF_8))
                        val eventName = LogicalArrayCodec.optCleanString(evObj, "event")
                        val data = evObj.optJSONObject("data") ?: JSONObject()
                        if (eventName.isNotEmpty()) {
                            listener.onSocialEventReceived(serverNodeId, eventName, data)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_DOMAIN_RESULT -> {
                    try {
                        val res = LogicalArrayCodec.parseStrictJsonObject(
                            String(payload, Charsets.UTF_8),
                            LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 3,
                        )
                        val reqId = LogicalArrayCodec.optCleanString(res, "req_id")
                        if (reqId.isNotEmpty()) {
                            pendingDomainControls.remove(reqId)?.complete(res)
                        }
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialWire", "Rejected malformed 0x61 domain result: ${t.message}")
                    }
                }

                FRAME_DOMAIN_TOPOLOGY_UPDATE -> {
                    try {
                        val raw = LogicalArrayCodec.parseStrictJsonObject(
                            String(payload, Charsets.UTF_8),
                            LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 1,
                        )
                        val topo = raw.optJSONObject("domain_topology") ?: raw
                        listener.onDomainTopologyUpdated(serverNodeId, topo)
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialWire", "Rejected malformed 0x62 domain topology: ${t.message}")
                    }
                }

                FRAME_DOMAIN_EVENT -> {
                    try {
                        val evObj = LogicalArrayCodec.parseStrictJsonObject(
                            String(payload, Charsets.UTF_8),
                            LogicalArrayCodec.DOMAIN_MAX_JSON_DEPTH + 2,
                        )
                        val eventName = LogicalArrayCodec.optCleanString(evObj, "event")
                        val rawData = evObj.optJSONObject("payload") ?: evObj.optJSONObject("data") ?: JSONObject()
                        val outerDomainId = LogicalArrayCodec.optCleanString(evObj, "domain_id")
                        val data = if (outerDomainId.isNotEmpty() && LogicalArrayCodec.optCleanString(rawData, "domain_id").isEmpty()) {
                            JSONObject(rawData.toString()).put("domain_id", outerDomainId)
                        } else {
                            rawData
                        }
                        if (eventName.isNotEmpty()) {
                            listener.onDomainEventReceived(serverNodeId, eventName, data)
                        }
                    } catch (t: Throwable) {
                        CatLinkDiagLogger.log("WARN", "SocialWire", "Rejected malformed 0x63 domain event: ${t.message}")
                    }
                }

                FRAME_BUNDLE_COMPLETE -> {
                    try {
                        val msg = JSONObject(String(payload, Charsets.UTF_8))
                        val reqId = msg.optString("req_id", "").trim()
                        val bundleId = msg.optString("bundle_id", "").trim()
                        val target = (if (reqId.isNotEmpty()) pendingBundleOps.remove(reqId) else null)
                            ?: (if (bundleId.isNotEmpty()) pendingBundleOpsById.remove(bundleId) else null)
                        if (target != null) {
                            if (reqId.isNotEmpty()) pendingBundleOps.remove(reqId, target)
                            if (bundleId.isNotEmpty()) pendingBundleOpsById.remove(bundleId, target)
                            target.complete(msg)
                        }
                    } catch (_: Throwable) {
                    }
                }

                FRAME_BUNDLE_DOWNLOAD_RES -> {
                    try {
                        val decoded = CatLinkRelayCrypto.decodeHybridFramePayload(payload)
                        val reqId = decoded.header.optString("req_id", "").trim()
                        val bundleId = decoded.header.optString("bundle_id", "").trim()
                        val session = if (reqId.isNotEmpty()) {
                            pendingDownloads[reqId]
                        } else {
                            pendingDownloads.values.firstOrNull { it.bundleId == bundleId }
                        }
                        session?.enqueueChunk(decoded.header, decoded.data)
                    } catch (_: Throwable) {
                    }
                }

                FRAME_ERROR_FRAME -> {
                    try {
                        val err = JSONObject(String(payload, Charsets.UTF_8))
                        val reqId = err.optString("req_id", "").trim()
                        val code = err.optString("code", "REMOTE_ERROR").ifBlank { "REMOTE_ERROR" }
                        val message = err.optString("message", "Cloud relay error").ifBlank { "Cloud relay error" }
                        val ex = IllegalStateException("[$code] $message")
                        if (reqId.isNotEmpty()) {
                            pendingControls.remove(reqId)?.completeExceptionally(ex)
                            pendingDomainControls.remove(reqId)?.completeExceptionally(ex)
                            pendingAcks.remove(reqId)?.completeExceptionally(ex)
                            pendingSubAcks.remove(reqId)?.completeExceptionally(ex)
                            pendingRangeSync.remove(reqId)?.completeExceptionally(ex)
                            pendingBundleOps.remove(reqId)?.completeExceptionally(ex)
                            pendingDownloads[reqId]?.fail(ex)
                        } else if (code.startsWith("BUNDLE_")) {
                            activeUploadAborts.values.forEach { it.compareAndSet(null, ex) }
                            pendingBundleOps.values.forEach { it.completeExceptionally(ex) }
                        }
                    } catch (_: Throwable) {
                    }
                }
            }
        }
    }

    private class FatalSocialAuthException(val code: String, message: String) : Exception("[$code] $message")

    private val running = AtomicBoolean(false)
    private val pausedNoNetwork = AtomicBoolean(false)
    private val sessions = ConcurrentHashMap<String, NodeSession>()
    private val pingSeq = AtomicLong(0L)
    private val random = SecureRandom()
    private val bundleSemaphore = Semaphore(2, true)
    private val pingExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "catlink-social-hb").apply { isDaemon = true }
    }
    private val rangeSyncExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "catlink-social-rangesync").apply { isDaemon = true }
    }
    private val pingScheduleLock = Any()
    private val scheduledPingFuture = AtomicReference<ScheduledFuture<*>?>(null)

    @Volatile
    var backgroundPowerSave: Boolean = false

    fun isConnected(): Boolean = sessions.values.any { it.connected.get() }

    fun isRunning(): Boolean = running.get()

    fun connectedNodeIds(): List<String> =
        sessions.values.filter { it.connected.get() }.map { it.serverNodeId }.sorted()

    fun connectedNodeSnapshots(): List<Triple<String, Boolean, Long>> =
        sessions.values.map { Triple(it.serverNodeId, it.connected.get(), it.lastRttMs.get()) }

    fun pickConnectedNodeId(preferredNodeId: String? = null): String? =
        pickBestSession(preferredNodeId)?.serverNodeId

    fun sendDomainControl(
        action: String,
        params: JSONObject = JSONObject(),
        preferredNodeId: String? = null,
        timeoutMs: Long = 15_000L,
    ): Pair<String, JSONObject> {
        val sess = pickBestSession(preferredNodeId)
            ?: throw IllegalStateException("[CLOUD_NOT_CONNECTED] 逻辑阵列云通道尚未连接，请稍后重试")
        val reqId = "dc_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val req = JSONObject()
            .put("req_id", reqId)
            .put("action", action)
            .put("params", params)
        val fut = CompletableFuture<JSONObject>()
        sess.pendingDomainControls[reqId] = fut
        try {
            sess.sendFrame(FRAME_DOMAIN_CONTROL, req.toString().toByteArray(Charsets.UTF_8))
            val res = awaitFuture(fut, timeoutMs, "0x60 $action")
            if (!res.optBoolean("ok", false)) {
                val code = LogicalArrayCodec.optCleanString(res, "error_code").ifBlank { "DOMAIN_CONTROL_FAILED" }
                val msg = LogicalArrayCodec.optCleanString(res, "error_message").ifBlank { "操作 $action 失败" }
                throw IllegalStateException("[$code] $msg")
            }
            return sess.serverNodeId to (res.optJSONObject("data") ?: JSONObject())
        } finally {
            sess.pendingDomainControls.remove(reqId, fut)
        }
    }

    fun start(relays: List<SocialRelayEndpoint>) {
        if (relays.isEmpty()) return
        pausedNoNetwork.set(false)
        val firstStart = running.compareAndSet(false, true)
        updateRelays(relays)
        if (firstStart) {
            val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
            rescheduleHeartbeat(timing.pingIntervalMs)
        }
    }

    private fun isSameNormalizedEndpoint(a: SocialRelayEndpoint, b: SocialRelayEndpoint): Boolean {
        return a.nodeId == b.nodeId &&
            a.host.trim().equals(b.host.trim(), ignoreCase = true) &&
            a.port == b.port &&
            ConnectionConfig.normalizeSha256(a.certSha256) == ConnectionConfig.normalizeSha256(b.certSha256) &&
            a.sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
                .equals(b.sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }, ignoreCase = true)
    }

    private fun isPortDowngradeOnly(cur: SocialRelayEndpoint, next: SocialRelayEndpoint): Boolean {
        return cur.nodeId == next.nodeId &&
            cur.host.trim().equals(next.host.trim(), ignoreCase = true) &&
            ConnectionConfig.normalizeSha256(cur.certSha256) == ConnectionConfig.normalizeSha256(next.certSha256) &&
            cur.sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
                .equals(next.sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }, ignoreCase = true) &&
            cur.port == 443 &&
            next.port == 80
    }

    fun updateRelays(relays: List<SocialRelayEndpoint>) {
        val deduped = SocialRelayDeduper.deduplicateForWire(relays)
        val desiredById = LinkedHashMap<String, SocialRelayEndpoint>()
        for (r in deduped) {
            desiredById[r.nodeId] = r
        }
        // Remove retired nodes if any
        for ((key, sess) in sessions.entries.toList()) {
            if (!desiredById.containsKey(key)) {
                sessions.remove(key)?.stop()
            } else {
                val nextEp = desiredById[key]!!
                val curEp = sess.endpoint
                if (!isSameNormalizedEndpoint(curEp, nextEp) && !isPortDowngradeOnly(curEp, nextEp)) {
                    sess.endpoint = nextEp
                    sess.forceReconnect("endpoint_updated")
                }
            }
        }
        // Start new active nodes
        for ((key, ep) in desiredById) {
            if (!sessions.containsKey(key) && running.get()) {
                val sess = NodeSession(ep)
                if (sessions.putIfAbsent(key, sess) == null) {
                    sess.startThread()
                }
            }
        }
    }

    fun setPowerSaveMode(enabled: Boolean) {
        val changed = backgroundPowerSave != enabled
        backgroundPowerSave = enabled
        val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(enabled)
        for (sess in sessions.values) {
            try {
                sess.socket?.soTimeout = timing.readIdleTimeoutMs
            } catch (_: Exception) {
            }
        }
        if (changed && running.get()) {
            rescheduleHeartbeat(if (enabled) timing.pingIntervalMs else minOf(5_000L, timing.pingIntervalMs))
        }
    }

    fun pauseForNoNetwork() {
        pausedNoNetwork.set(true)
        for (sess in sessions.values) {
            sess.closeSocket("no_network")
        }
        notifyConnectionStateChanged()
    }

    fun forceReconnect(reason: String) {
        pausedNoNetwork.set(false)
        if (!running.get()) return
        for (sess in sessions.values) {
            sess.forceReconnect(reason)
        }
    }

    fun stop() {
        running.set(false)
        pausedNoNetwork.set(false)
        synchronized(pingScheduleLock) {
            scheduledPingFuture.getAndSet(null)?.cancel(false)
        }
        for (sess in sessions.values) {
            sess.stop()
        }
        sessions.clear()
        notifyConnectionStateChanged()
    }

    fun awaitConnected(timeoutMs: Long = 10_000L): Boolean {
        if (isConnected()) return true
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.coerceAtLeast(100L))
        while (running.get() && System.nanoTime() < deadline) {
            if (isConnected()) return true
            try {
                Thread.sleep(60L)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return isConnected()
            }
        }
        return isConnected()
    }

    private fun pickBestSession(preferredNodeId: String? = null): NodeSession? {
        if (!preferredNodeId.isNullOrBlank()) {
            val pref = sessions.values.firstOrNull {
                it.connected.get() && (it.serverNodeId == preferredNodeId || it.nodeKey == preferredNodeId)
            }
            if (pref != null) return pref
        }
        return sessions.values
            .filter { it.connected.get() }
            .minByOrNull { it.lastRttMs.get() }
    }

    fun sendSocialControl(
        action: String,
        params: JSONObject = JSONObject(),
        timeoutMs: Long = 15_000L,
    ): JSONObject {
        val sess = pickBestSession()
            ?: throw IllegalStateException("社交云通道尚未连接，请稍后重试")
        val reqId = "sc_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val req = JSONObject()
            .put("req_id", reqId)
            .put("action", action)
            .put("params", params)
        val fut = CompletableFuture<JSONObject>()
        sess.pendingControls[reqId] = fut
        try {
            sess.sendFrame(FRAME_SOCIAL_CONTROL, req.toString().toByteArray(Charsets.UTF_8))
            val res = awaitFuture(fut, timeoutMs, "0x50 $action")
            if (!res.optBoolean("ok", false)) {
                val code = LogicalArrayCodec.optCleanString(res, "error_code").ifBlank { "SOCIAL_CONTROL_FAILED" }
                val msg = LogicalArrayCodec.optCleanString(res, "error_message").ifBlank { "操作 $action 失败" }
                throw IllegalStateException("[$code] $msg")
            }
            return res.optJSONObject("data") ?: JSONObject()
        } finally {
            sess.pendingControls.remove(reqId, fut)
        }
    }

    fun updateSubscriptions(add: List<String> = emptyList(), remove: List<String> = emptyList()) {
        if (add.isEmpty() && remove.isEmpty()) return
        val addArr = JSONArray().apply { add.forEach { put(it) } }
        val remArr = JSONArray().apply { remove.forEach { put(it) } }
        for (sess in sessions.values) {
            if (!sess.connected.get()) continue
            val reqId = "sub_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
            val payload = JSONObject()
                .put("req_id", reqId)
                .put("add", addArr)
                .put("remove", remArr)
                .toString()
                .toByteArray(Charsets.UTF_8)
            try {
                sess.sendFrame(FRAME_SUBSCRIPTIONS_UPDATE, payload)
            } catch (_: Throwable) {
            }
        }
    }

    fun sendSocialEnvelope(
        envelope: JSONObject,
        fanoutAllNodes: Boolean = true,
        timeoutMs: Long = 15_000L,
    ): JSONObject {
        val connectedSessions = sessions.values.filter { it.connected.get() }
        if (connectedSessions.isEmpty()) {
            throw IllegalStateException("社交云通道尚未连接，消息未能发送")
        }
        val targets = if (fanoutAllNodes) connectedSessions else listOfNotNull(pickBestSession())
        val futures = ArrayList<Pair<NodeSession, Pair<String, CompletableFuture<JSONObject>>>>(targets.size)

        for (sess in targets) {
            val reqId = "env_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
            val copy = JSONObject(envelope.toString()).put("req_id", reqId)
            val fut = CompletableFuture<JSONObject>()
            sess.pendingAcks[reqId] = fut
            try {
                sess.sendFrame(FRAME_RELAY_ENVELOPE, copy.toString().toByteArray(Charsets.UTF_8))
                futures.add(sess to (reqId to fut))
            } catch (t: Throwable) {
                sess.pendingAcks.remove(reqId, fut)
                fut.completeExceptionally(t)
                futures.add(sess to (reqId to fut))
            }
        }

        var firstAccepted: JSONObject? = null
        var lastError: Throwable? = null
        val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)

        try {
            for ((_, pair) in futures) {
                val (_, fut) = pair
                val remainMs = TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime()).coerceAtLeast(100L)
                try {
                    val ack = awaitFuture(fut, if (firstAccepted != null) minOf(remainMs, 1_500L) else remainMs, "0x10 ENVELOPE_ACK")
                    val status = ack.optString("status", "")
                    if (status == "CLOUD_STORED" || status == "DUPLICATE") {
                        if (firstAccepted == null) firstAccepted = ack
                    } else {
                        val code = ack.optString("error_code", "ENVELOPE_REJECTED")
                        val msg = ack.optString("error_message", "云节点拒绝信封 ($status)")
                        lastError = IllegalStateException("[$code] $msg")
                    }
                } catch (t: Throwable) {
                    if (lastError == null) lastError = t
                }
            }
        } finally {
            for ((sess, pair) in futures) {
                sess.pendingAcks.remove(pair.first, pair.second)
            }
        }

        return firstAccepted ?: throw (lastError ?: IllegalStateException("所有云节点发送失败"))
    }

    fun sendStateTrackUpdate(msgId: String, targetEntity: String, fromPeer: String, stage: Int) {
        val creds = credentialsProvider() ?: return
        val st = JSONObject()
            .put("msg_id", msgId)
            .put("target_entity", targetEntity)
            .put("from_peer", fromPeer)
            .put("reporter_peer", "${creds.uid}:${creds.deviceId}")
            .put("stage", stage)
            .put("ack_seq", System.currentTimeMillis())
            .put("updated_at_ms", System.currentTimeMillis())
            .toString()
            .toByteArray(Charsets.UTF_8)
        for (sess in sessions.values) {
            if (!sess.connected.get()) continue
            try {
                sess.sendFrame(FRAME_STATE_TRACK_UPDATE, st)
            } catch (_: Throwable) {
            }
        }
    }

    fun triggerRangeSyncAll() {
        for (sess in sessions.values) {
            if (sess.connected.get()) {
                scheduleRangeSync(sess)
            }
        }
    }

    fun uploadSocialBundle(
        targetEntity: String,
        plainInput: InputStream,
        plainBytes: Long,
        fileKey32: ByteArray,
        baseNonce12: ByteArray,
        tempDir: File,
    ): UploadedSocialBundle {
        if (plainBytes <= 0L || plainBytes > SocialCrypto.CBIN_V2_MAX_PLAIN_BYTES) {
            throw IllegalArgumentException("社交附件大小超出限制 (1B..32MiB): $plainBytes")
        }
        val sess = pickBestSession()
            ?: throw IllegalStateException("社交云通道尚未连接，无法上传附件")
        val acquired = try {
            bundleSemaphore.tryAcquire(30L, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw IllegalStateException("等待社交附件通道被中断", e)
        }
        if (!acquired) throw IllegalStateException("并发附件传输过多，请稍后重试")

        if (!tempDir.exists()) tempDir.mkdirs()
        val bundleId = "bnd_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        val tempEnc = File(tempDir, "catlink_social_up_$bundleId.cbin2.tmp")
        try {
            val stats = BufferedOutputStream(FileOutputStream(tempEnc), WIRE_BUF_BYTES).use { fos ->
                SocialCrypto.encryptCbinV2Stream(
                    input = plainInput,
                    output = fos,
                    fileKey32 = fileKey32,
                    bundleId = bundleId,
                    plainTotalBytes = plainBytes,
                    chunkPlainSize = SocialCrypto.CBIN_V2_DEFAULT_CHUNK_PLAIN_SIZE,
                    baseNonce12 = baseNonce12,
                )
            }

            // 1. 0x20 BUNDLE_UPLOAD_INIT
            val initReqId = "sbinit_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
            val initObj = JSONObject()
                .put("req_id", initReqId)
                .put("bundle_id", bundleId)
                .put("bundle_sha256", stats.bundleSha256)
                .put("total_bytes", stats.totalEncryptedBytes)
                .put("target_entity", targetEntity)
                .put("ttl_sec", 72 * 3600)
            val initRes = sendBundleOpAndAwait(sess, FRAME_BUNDLE_UPLOAD_INIT, initReqId, bundleId, initObj, 30_000L)
            val initStatus = initRes.optString("status", "")
            when (initStatus) {
                "ALREADY_EXISTS" -> Unit
                "READY_TO_STREAM" -> {
                    val abortRef = AtomicReference<Throwable?>(null)
                    sess.activeUploadAborts[bundleId] = abortRef
                    try {
                        val buf = ByteArray(WIRE_BUF_BYTES)
                        var offset = 0L
                        BufferedInputStream(FileInputStream(tempEnc), WIRE_BUF_BYTES).use { fis ->
                            while (offset < stats.totalEncryptedBytes) {
                                abortRef.get()?.let { throw it }
                                if (!sess.connected.get()) throw IllegalStateException("上传附件期间连接断开")
                                val toRead = minOf(buf.size.toLong(), stats.totalEncryptedBytes - offset).toInt()
                                val n = fis.read(buf, 0, toRead)
                                if (n <= 0) throw IllegalStateException("读取临时加密附件提前结束")
                                val hdr = JSONObject().put("bundle_id", bundleId).put("offset", offset)
                                val hybrid = CatLinkRelayCrypto.encodeHybridFramePayload(hdr, buf, 0, n)
                                sess.sendFrame(FRAME_BUNDLE_CHUNK, hybrid)
                                offset += n.toLong()
                            }
                        }
                        abortRef.get()?.let { throw it }
                    } finally {
                        sess.activeUploadAborts.remove(bundleId, abortRef)
                    }

                    val finReqId = "sbfin_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
                    val finObj = JSONObject()
                        .put("req_id", finReqId)
                        .put("bundle_id", bundleId)
                        .put("finish", true)
                    val finRes = sendBundleOpAndAwait(sess, FRAME_BUNDLE_COMPLETE, finReqId, bundleId, finObj, 90_000L)
                    val finStatus = finRes.optString("status", "")
                    if (finStatus != "STORED" && finStatus != "ALREADY_EXISTS") {
                        val code = finRes.optString("error_code", "BUNDLE_FINALIZE_FAILED")
                        val msg = finRes.optString("error_message", "云节点校验社交附件失败")
                        throw IllegalStateException("[$code] $msg")
                    }
                }
                else -> {
                    val code = initRes.optString("error_code", "BUNDLE_INIT_REJECTED")
                    val msg = initRes.optString("error_message", "云节点拒绝社交附件上传 ($initStatus)")
                    throw IllegalStateException("[$code] $msg")
                }
            }

            return UploadedSocialBundle(
                bundleId = bundleId,
                nodeId = sess.serverNodeId,
                plainSha256 = stats.plainSha256,
                bundleSha256 = stats.bundleSha256,
                plainTotalBytes = stats.plainTotalBytes,
                totalWireBytes = stats.totalEncryptedBytes,
            )
        } finally {
            try {
                if (tempEnc.exists()) tempEnc.delete()
            } catch (_: Exception) {
            }
            bundleSemaphore.release()
        }
    }

    fun downloadSocialBundle(
        bundleId: String,
        preferredNodeId: String?,
        fileKey32: ByteArray,
        expectedBaseNonceHex: String,
        expectedBundleSha256: String,
        expectedPlainSha256: String,
        destPlainFile: File,
        tempDir: File,
    ): CbinV2DecryptStats {
        val normNonce = expectedBaseNonceHex.trim().lowercase(Locale.ROOT)
        val normBundleSha = expectedBundleSha256.trim().lowercase(Locale.ROOT)
        val normPlainSha = expectedPlainSha256.trim().lowercase(Locale.ROOT)
        SocialCrypto.fromHexExact(normNonce, 12, "expected_base_nonce_hex")
        SocialCrypto.fromHexExact(normBundleSha, 32, "expected_bundle_sha256")
        SocialCrypto.fromHexExact(normPlainSha, 32, "expected_plain_sha256")

        val candidates = ArrayList<NodeSession>()
        pickBestSession(preferredNodeId)?.let { candidates.add(it) }
        for (s in sessions.values) {
            if (s.connected.get() && candidates.none { it === s }) {
                candidates.add(s)
            }
        }
        if (candidates.isEmpty()) {
            throw IllegalStateException("社交云通道未连接，无法下载附件")
        }

        val acquired = try {
            bundleSemaphore.tryAcquire(30L, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw IllegalStateException("等待社交下载通道被中断", e)
        }
        if (!acquired) throw IllegalStateException("并发附件下载过多")

        if (!tempDir.exists()) tempDir.mkdirs()
        destPlainFile.parentFile?.mkdirs()
        val suffix = UUID.randomUUID().toString().replace("-", "").take(10)
        val tempEnc = File(tempDir, "catlink_social_dl_enc_$suffix.cbin2.tmp")
        val tempPlain = File(tempDir, "catlink_social_dl_plain_$suffix.tmp")

        try {
            var lastErr: Throwable? = null
            for (sess in candidates) {
                try {
                    downloadBundleFromSession(sess, bundleId, tempEnc, normBundleSha)
                    val decStats = BufferedInputStream(FileInputStream(tempEnc), WIRE_BUF_BYTES).use { encIn ->
                        BufferedOutputStream(FileOutputStream(tempPlain), WIRE_BUF_BYTES).use { plainOut ->
                            SocialCrypto.decryptCbinV2Stream(
                                input = encIn,
                                output = plainOut,
                                fileKey32 = fileKey32,
                                bundleId = bundleId,
                                expectedBaseNonceHex = normNonce,
                                expectedBundleSha256 = normBundleSha,
                                expectedPlainSha256 = normPlainSha,
                            )
                        }
                    }
                    if (destPlainFile.exists()) destPlainFile.delete()
                    if (!tempPlain.renameTo(destPlainFile)) {
                        tempPlain.copyTo(destPlainFile, overwrite = true)
                        tempPlain.delete()
                    }
                    // Send 0x25 BUNDLE_RELEASE_ACK best-effort
                    try {
                        val creds = credentialsProvider()
                        val ackObj = JSONObject()
                            .put("bundle_id", bundleId)
                            .put("receiver_peer", if (creds != null) "${creds.uid}:${creds.deviceId}" else "")
                        sess.sendFrame(FRAME_BUNDLE_RELEASE_ACK, ackObj.toString().toByteArray(Charsets.UTF_8))
                    } catch (_: Throwable) {
                    }
                    return decStats
                } catch (t: Throwable) {
                    lastErr = t
                    if (tempEnc.exists()) tempEnc.delete()
                    if (tempPlain.exists()) tempPlain.delete()
                }
            }
            throw (lastErr ?: IllegalStateException("附件下载失败"))
        } finally {
            try {
                if (tempEnc.exists()) tempEnc.delete()
            } catch (_: Exception) {
            }
            try {
                if (tempPlain.exists()) tempPlain.delete()
            } catch (_: Exception) {
            }
            bundleSemaphore.release()
        }
    }

    private fun downloadBundleFromSession(
        sess: NodeSession,
        bundleId: String,
        destEncFile: File,
        expectedBundleSha256: String,
    ) {
        val normSha = expectedBundleSha256.trim().lowercase(Locale.ROOT)
        SocialCrypto.fromHexExact(normSha, 32, "expected_bundle_sha256")
        val reqId = "sbdl_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
        val dl = BundleDownloadSession(reqId, bundleId)
        sess.pendingDownloads[reqId] = dl
        try {
            val req = JSONObject()
                .put("req_id", reqId)
                .put("bundle_id", bundleId)
                .put("offset", 0L)
            sess.sendFrame(FRAME_BUNDLE_DOWNLOAD_REQ, req.toString().toByteArray(Charsets.UTF_8))

            val digest = MessageDigest.getInstance("SHA-256")
            var expectedOffset = 0L
            var knownTotalBytes = -1L

            BufferedOutputStream(FileOutputStream(destEncFile), WIRE_BUF_BYTES).use { fos ->
                while (true) {
                    val ev = dl.queue.poll(45_000L, TimeUnit.MILLISECONDS)
                        ?: throw TimeoutException("下载社交附件 $bundleId 超时")
                    when (ev) {
                        is DownloadChunkEvent.Failure -> throw ev.error
                        is DownloadChunkEvent.Chunk -> {
                            dl.onChunkConsumed(ev.data.size)
                            val hdr = ev.header
                            val chunkOffset = hdr.optLong("offset", -1L)
                            if (chunkOffset != expectedOffset) {
                                throw IllegalStateException("社交附件分片偏移错位: expected=$expectedOffset got=$chunkOffset")
                            }
                            val frameTotal = hdr.optLong("total_bytes", -1L)
                            if (frameTotal > SocialCrypto.CBIN_V2_MAX_WIRE_BYTES) {
                                throw SecurityException("社交附件超过 32 MiB+64 KiB 密文上限")
                            }
                            if (frameTotal >= 0L) knownTotalBytes = frameTotal
                            val nextOffset = expectedOffset + ev.data.size.toLong()
                            if (nextOffset > SocialCrypto.CBIN_V2_MAX_WIRE_BYTES) {
                                throw SecurityException("社交附件累计字节超过上限")
                            }
                            if (ev.data.isNotEmpty()) {
                                fos.write(ev.data)
                                digest.update(ev.data)
                                expectedOffset = nextOffset
                            }
                            val isDone = hdr.optBoolean("eof", false) ||
                                hdr.optBoolean("done", false) ||
                                (knownTotalBytes >= 0L && expectedOffset >= knownTotalBytes)
                            if (isDone) {
                                if (knownTotalBytes >= 0L && expectedOffset != knownTotalBytes) {
                                    throw IllegalStateException("社交附件长度不符: $expectedOffset != $knownTotalBytes")
                                }
                                break
                            }
                        }
                    }
                }
                fos.flush()
            }
            val actual = SocialCrypto.toHex(digest.digest())
            if (!CatLinkRelayCrypto.constantTimeHexEquals(actual, normSha)) {
                throw SecurityException("CBIN_V2_HASH_MISMATCH: expected=$normSha actual=$actual")
            }
        } finally {
            dl.close()
            sess.pendingDownloads.remove(reqId, dl)
        }
    }

    private fun sendBundleOpAndAwait(
        sess: NodeSession,
        frameType: Int,
        reqId: String,
        bundleId: String,
        payloadObj: JSONObject,
        timeoutMs: Long,
    ): JSONObject {
        val fut = CompletableFuture<JSONObject>()
        sess.pendingBundleOps[reqId] = fut
        sess.pendingBundleOpsById[bundleId] = fut
        try {
            sess.sendFrame(frameType, payloadObj.toString().toByteArray(Charsets.UTF_8))
            return awaitFuture(fut, timeoutMs, "social_bundle_op")
        } finally {
            sess.pendingBundleOps.remove(reqId, fut)
            sess.pendingBundleOpsById.remove(bundleId, fut)
        }
    }

    private fun scheduleRangeSync(sess: NodeSession) {
        if (!sess.rangeSyncRunning.compareAndSet(false, true)) return
        try {
            rangeSyncExecutor.execute {
                try {
                    runRangeSyncForSession(sess)
                } catch (t: Throwable) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "SocialSync",
                        "RangeSync on ${sess.serverNodeId} failed: ${t.javaClass.simpleName}: ${t.message}"
                    )
                } finally {
                    sess.rangeSyncRunning.set(false)
                }
            }
        } catch (_: Throwable) {
            sess.rangeSyncRunning.set(false)
        }
    }

    private fun runRangeSyncForSession(sess: NodeSession) {
        if (!sess.connected.get()) return
        val entities = listener.listSocialSyncEntities()
        if (entities.isEmpty()) return

        val summary = listener.buildRangeSyncSummary(entities, sess.socialRetentionMs)
        val reqId = "rs_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
        val bucketsArr = JSONArray()
        for (b in summary.buckets) {
            bucketsArr.put(
                JSONObject()
                    .put("bucket_id", b.bucketId)
                    .put("count", b.count)
                    .put("xor_hex", b.xorHex)
            )
        }
        val reqObj = JSONObject()
            .put("req_id", reqId)
            .put("phase", "summary")
            .put("entities", JSONArray().apply { entities.forEach { put(it) } })
            .put("total_count", summary.totalCount)
            .put("total_xor_hex", summary.totalXorHex)
            .put("buckets", bucketsArr)

        val summaryRes = sendRangeSyncAndAwait(sess, reqId, reqObj, 15_000L)
        if (summaryRes.optBoolean("in_sync", false)) return

        val diffBuckets = summaryRes.optJSONObject("diff_buckets") ?: return
        val missingIds = LinkedHashSet<String>()
        val keys = diffBuckets.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            val arr = diffBuckets.optJSONArray(k) ?: continue
            for (i in 0 until arr.length()) {
                val mid = arr.optString(i, "").trim()
                if (mid.isNotEmpty() && !summary.knownMsgIds.contains(mid)) {
                    missingIds.add(mid)
                }
            }
        }
        if (missingIds.isEmpty()) return

        val idList = missingIds.toList()
        var idx = 0
        while (idx < idList.size && sess.connected.get() && running.get()) {
            val end = minOf(idList.size, idx + SOCIAL_MAX_FETCH_IDS)
            val batch = idList.subList(idx, end)
            val fetchReqId = "rsf_${System.currentTimeMillis()}_${UUID.randomUUID().toString().replace("-", "").take(8)}"
            val fetchReq = JSONObject()
                .put("req_id", fetchReqId)
                .put("phase", "fetch")
                .put("entities", JSONArray().apply { entities.forEach { put(it) } })
                .put("want_msg_ids", JSONArray().apply { batch.forEach { put(it) } })
            val fetchRes = sendRangeSyncAndAwait(sess, fetchReqId, fetchReq, 20_000L)
            val envelopes = fetchRes.optJSONArray("envelopes")
            if (envelopes != null) {
                for (j in 0 until envelopes.length()) {
                    val env = envelopes.optJSONObject(j) ?: continue
                    listener.onEnvelopeReceived(sess.serverNodeId, env)
                }
            }
            val states = fetchRes.optJSONArray("state_updates")
            if (states != null) {
                for (j in 0 until states.length()) {
                    val st = states.optJSONObject(j) ?: continue
                    listener.onStateTrackReceived(sess.serverNodeId, st)
                }
            }
            idx = end
            // Respect server's 2 req / 5s rate limit when multiple batches are needed
            if (idx < idList.size) {
                try {
                    Thread.sleep(2_600L)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    break
                }
            }
        }
    }

    private fun sendRangeSyncAndAwait(
        sess: NodeSession,
        reqId: String,
        reqObj: JSONObject,
        timeoutMs: Long,
    ): JSONObject {
        val fut = CompletableFuture<JSONObject>()
        sess.pendingRangeSync[reqId] = fut
        try {
            sess.sendFrame(FRAME_RANGE_SYNC_REQ, reqObj.toString().toByteArray(Charsets.UTF_8))
            return awaitFuture(fut, timeoutMs, "0x13 RANGE_SYNC")
        } finally {
            sess.pendingRangeSync.remove(reqId, fut)
        }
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
            } catch (_: Throwable) {
            }
        }
    }

    private fun runHeartbeatTick() {
        if (!running.get()) return
        val timing = CatLinkNativeHelpers.resolveCloud5gHeartbeatTiming(backgroundPowerSave)
        if (!pausedNoNetwork.get()) {
            val now = System.currentTimeMillis()
            for (sess in sessions.values) {
                sess.sendPingIfDue(now, timing)
            }
        }
        rescheduleHeartbeat(timing.pingIntervalMs)
    }

    @Volatile
    private var lastNotifiedConnectedIds: List<String>? = null

    private fun notifyConnectionStateChanged() {
        try {
            val current = connectedNodeIds()
            val prev = lastNotifiedConnectedIds
            if (prev != null && prev == current) return
            lastNotifiedConnectedIds = current
            listener.onConnectionChanged(current)
        } catch (_: Throwable) {
        }
    }

    private fun openPinnedSocket(
        ep: SocialRelayEndpoint,
        onSocketCreated: ((SSLSocket) -> Unit)? = null,
    ): SSLSocket {
        val expectedPin = ConnectionConfig.normalizeSha256(ep.certSha256)
        if (!SocialCrypto.isHexExact(expectedPin, 32)) {
            throw CertificateException(
                "Social relay ${ep.nodeId} missing valid 64-hex cert_sha256 pin; refusing unpinned TLS connection"
            )
        }
        val tm: X509TrustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                if (chain.isEmpty()) throw CertificateException("Empty server certificate chain")
                if (!PinnedTlsClientFactory.matchesPinnedFingerprint(chain[0].encoded, expectedPin)) {
                    throw CertificateException("Server certificate SHA-256 mismatch for ${ep.nodeId}")
                }
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf<TrustManager>(tm), random)
        val sock = ctx.socketFactory.createSocket() as SSLSocket
        try {
            onSocketCreated?.invoke(sock)
            val sni = ep.sni.trim().ifBlank { SocialCrypto.DEFAULT_RELAY_SNI }
            val params = sock.sslParameters
            if (sni.isNotEmpty()) {
                params.serverNames = listOf(SNIHostName(sni))
            }
            sock.sslParameters = params
            sock.connect(InetSocketAddress(ep.host, ep.port), 8_000)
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

    private fun readFrame(input: DataInputStream): Pair<Int, ByteArray> {
        val frameType = input.readUnsignedByte()
        val len = input.readInt()
        if (len < 0 || len > MAX_FRAME_READ_BYTES) {
            throw IllegalStateException("Invalid v2 wire frame length: $len")
        }
        val buf = ByteArray(len)
        input.readFully(buf)
        return frameType to buf
    }

    private fun <T> awaitFuture(future: CompletableFuture<T>, timeoutMs: Long, label: String): T {
        return try {
            future.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (e: ExecutionException) {
            val cause = e.cause
            when (cause) {
                is Exception -> throw cause
                is Error -> throw cause
                else -> throw IllegalStateException("$label 失败", e)
            }
        } catch (e: TimeoutException) {
            throw IllegalStateException("$label 超时 (${timeoutMs}ms)", e)
        }
    }

    companion object {
        private const val WIRE_BUF_BYTES = 65_536
        private const val MAX_DOWNLOAD_QUEUE_BYTES = 16L * 1024L * 1024L
        private const val HANDSHAKE_TIMEOUT_MS = 10_000
        private const val INITIAL_BACKOFF_MS = 1_000L
        private const val PRE_AUTH_MAX_FRAME_BYTES = 16 * 1024
        private const val MAX_FRAME_READ_BYTES = 8 * 1024 * 1024
        private const val SOCIAL_MAX_FETCH_IDS = 64

        private const val FRAME_SERVER_HELLO = 0x01
        private const val FRAME_CLIENT_AUTH = 0x02
        private const val FRAME_AUTH_OK = 0x03
        private const val FRAME_TOPOLOGY_UPDATE = 0x04
        private const val FRAME_DRAIN_NOTICE = 0x05
        private const val FRAME_PING = 0x06
        private const val FRAME_PONG = 0x07
        private const val FRAME_PEER_PRESENCE = 0x08
        private const val FRAME_RELAY_ENVELOPE = 0x10
        private const val FRAME_ENVELOPE_ACK = 0x11
        private const val FRAME_STATE_TRACK_UPDATE = 0x12
        private const val FRAME_RANGE_SYNC_REQ = 0x13
        private const val FRAME_RANGE_SYNC_RES = 0x14
        private const val FRAME_BUNDLE_UPLOAD_INIT = 0x20
        private const val FRAME_BUNDLE_CHUNK = 0x21
        private const val FRAME_BUNDLE_COMPLETE = 0x22
        private const val FRAME_BUNDLE_DOWNLOAD_REQ = 0x23
        private const val FRAME_BUNDLE_DOWNLOAD_RES = 0x24
        private const val FRAME_BUNDLE_RELEASE_ACK = 0x25
        private const val FRAME_SOCIAL_CONTROL = 0x50
        private const val FRAME_SOCIAL_RESULT = 0x51
        private const val FRAME_SUBSCRIPTIONS_UPDATE = 0x52
        private const val FRAME_SUBSCRIPTIONS_ACK = 0x53
        private const val FRAME_PUBLIC_TOPOLOGY_UPDATE = 0x54
        private const val FRAME_SOCIAL_EVENT = 0x55
        private const val FRAME_DOMAIN_CONTROL = 0x60
        private const val FRAME_DOMAIN_RESULT = 0x61
        private const val FRAME_DOMAIN_TOPOLOGY_UPDATE = 0x62
        private const val FRAME_DOMAIN_EVENT = 0x63
        private const val FRAME_ERROR_FRAME = 0x7f

        fun isSocialEntity(entity: String): Boolean =
            entity.startsWith("u_") ||
                entity.startsWith("u:") ||
                entity.startsWith("dm:") ||
                entity.startsWith("room:")
    }
}
