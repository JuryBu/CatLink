package io.github.jurybu.catlink.adb

import android.annotation.SuppressLint
import io.github.jurybu.catlink.CatLinkDiagLogger
import io.github.jurybu.catlink.remote.RemoteTunnelProtocol
import java.io.BufferedInputStream
import java.io.Closeable
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

data class AdbRelayNode(
    val nodeId: String,
    val host: String,
    val port: Int,
    val sni: String,
    val certSha256: String,
    val priority: Int = 100,
)

/**
 * Pure user-space pinned TLS 1.3 reverse ADB host tunnel (`role = "host"`).
 *
 * Uses a two-phase handshake to avoid pairing deadlocks with the gateway:
 * 1. [connectAndRegisterHost] establishes pinned TLS 1.3 to the first reachable relay node,
 *    writes the `CRMT1` host handshake frame, and returns `selectedNodeId` immediately so the
 *    caller can concurrently POST `/api/v1/adb/respond`.
 * 2. [awaitPairedAndStartLoops] blocks for the relay pairing reply, then runs bounded-memory
 *    multiplexed TCP forwarding strictly to loopback (`127.0.0.1`) ports in [allowedLocalPorts].
 */
class AdbReverseRelayTunnel(
    allowedLocalPorts: Set<Int>,
) : Closeable {

    private val allowedPorts: Set<Int> = allowedLocalPorts.toSet()

    init {
        require(allowedPorts.isNotEmpty()) { "allowedLocalPorts must not be empty" }
        require(allowedPorts.all { it in 1024..65535 }) {
            "All allowedLocalPorts must be within 1024..65535: $allowedPorts"
        }
    }

    private class LocalAdbStream(
        val targetPort: Int,
    ) {
        val socketRef = AtomicReference<Socket?>(null)
        val outboundQueue = ArrayBlockingQueue<ByteArray>(STREAM_WRITE_QUEUE_CAPACITY)
        val remoteHalfClosed = AtomicBoolean(false)
        val localHalfClosed = AtomicBoolean(false)
        val localCloseNotified = AtomicBoolean(false)
        val fullyClosed = AtomicBoolean(false)
    }

    private val closed = AtomicBoolean(false)
    private val hostRegistered = AtomicBoolean(false)
    private val paired = AtomicBoolean(false)
    private val queue = RemoteTunnelProtocol.DualPriorityFrameQueue()
    private val tcpStreams = ConcurrentHashMap<Int, LocalAdbStream>()
    private val pingCounter = AtomicLong(0L)

    @Volatile
    private var rawSocket: Socket? = null

    @Volatile
    private var sslSocket: SSLSocket? = null

    @Volatile
    private var connectingRawSocket: Socket? = null

    @Volatile
    private var bufferedInput: BufferedInputStream? = null

    @Volatile
    private var selectedNodeIdValue: String = ""

    @Volatile
    private var sidValue: String = ""

    @Volatile
    private var lastInboundAtMs: Long = System.currentTimeMillis()

    private val lastLocalConnectWarnAtMs = java.util.concurrent.atomic.AtomicLong(0L)

    @Volatile
    private var onClosedCallback: ((String) -> Unit)? = null

    private val ioPool = Executors.newCachedThreadPool { r ->
        Thread(r, "catlink-adb-tunnel-io").apply { isDaemon = true }
    }
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "catlink-adb-tunnel-ka").apply { isDaemon = true }
    }

    fun isAlive(): Boolean {
        if (closed.get() || !paired.get()) return false
        val s = sslSocket ?: return false
        if (s.isClosed) return false
        return (System.currentTimeMillis() - lastInboundAtMs) <= WATCHDOG_DEAD_MS
    }

    fun selectedNodeId(): String = selectedNodeIdValue

    fun sid(): String = sidValue

    /**
     * Phase 1: Dial dynamic pinned relay nodes in order, verify leaf cert SHA-256 both inside
     * X509TrustManager and post-handshake, transmit the `CRMT1` `host` handshake frame, and
     * immediately return the selected `nodeId` without blocking on peer pairing.
     */
    @Throws(IOException::class)
    fun connectAndRegisterHost(
        nodes: List<AdbRelayNode>,
        defaultSni: String,
        ticket: String,
        connectTimeoutMs: Int = 8_000,
    ): String {
        if (closed.get()) throw IOException("ADB 反向隧道已关闭")
        val cleanTicket = ticket.trim()
        if (cleanTicket.isEmpty()) throw IOException("缺少 ADB 会话票据")
        if (nodes.isEmpty()) throw IOException("缺少可用中继节点")
        if (!hostRegistered.compareAndSet(false, true)) {
            throw IOException("ADB 反向隧道已注册，不可重复连接")
        }

        val safeTimeout = connectTimeoutMs.coerceIn(1_000, 30_000)
        val hsBytes = RemoteTunnelProtocol.buildRoleHandshakeBytes("host", cleanTicket)
        var lastError: IOException? = null
        var attemptedAny = false

        for (node in nodes) {
            if (closed.get()) throw IOException("ADB 反向隧道已取消")
            val host = node.host.trim()
            val port = node.port
            val pin = RemoteTunnelProtocol.normalizePinHex(node.certSha256)
            val effectiveSni = node.sni.ifBlank { defaultSni }.trim()
            if (host.isEmpty() ||
                port !in 1..65535 ||
                pin == null ||
                !RemoteTunnelProtocol.isValidSniHostname(effectiveSni)
            ) {
                continue
            }
            attemptedAny = true
            var attemptRaw: Socket? = null
            var attemptSsl: SSLSocket? = null
            try {
                val (raw, ssl) = connectAndVerifyPinnedTls(
                    relayHost = host,
                    relayPort = port,
                    relaySni = effectiveSni,
                    expectedCertSha256 = pin,
                    connectTimeoutMs = safeTimeout,
                )
                attemptRaw = raw
                attemptSsl = ssl
                if (closed.get()) {
                    throw IOException("ADB 反向隧道在握手期间已关闭")
                }
                ssl.outputStream.write(hsBytes)
                ssl.outputStream.flush()

                val nodeId = node.nodeId.trim().ifBlank { "$host:$port" }
                rawSocket = raw
                sslSocket = ssl
                bufferedInput = BufferedInputStream(ssl.inputStream, 64 * 1024)
                selectedNodeIdValue = nodeId
                lastInboundAtMs = System.currentTimeMillis()
                if (closed.get()) {
                    rawSocket = null
                    sslSocket = null
                    bufferedInput = null
                    throw IOException("ADB 反向隧道在完成注册后已关闭")
                }
                CatLinkDiagLogger.log(
                    "INFO",
                    "AdbTunnel",
                    "Registered host role on relay node=$nodeId sni=$effectiveSni"
                )
                return nodeId
            } catch (t: Throwable) {
                try {
                    attemptSsl?.close()
                } catch (_: Exception) {
                }
                try {
                    attemptRaw?.close()
                } catch (_: Exception) {
                }
                val ioErr = if (t is IOException) {
                    t
                } else {
                    IOException("中继节点 ${node.nodeId.ifBlank { host }} 连接失败：${t.message ?: t.javaClass.simpleName}", t)
                }
                lastError = ioErr
                CatLinkDiagLogger.log(
                    "WARN",
                    "AdbTunnel",
                    "Relay node ${node.nodeId.ifBlank { host }} failed: ${ioErr.message}"
                )
            }
        }

        hostRegistered.set(false)
        if (!attemptedAny) {
            throw IOException("没有合法的已钉扎中继节点（缺少有效 cert_sha256 或 SNI）")
        }
        throw lastError ?: IOException("所有中继节点均不可达")
    }

    /**
     * Phase 2: Wait for the relay pairing reply (`ok && paired`), then start the writer,
     * reader, and 25s keepalive / 60s inbound watchdog loops on daemon threads.
     */
    @Throws(IOException::class)
    fun awaitPairedAndStartLoops(
        pairTimeoutMs: Int = 32_000,
        onClosed: (String) -> Unit = {},
    ) {
        if (closed.get()) throw IOException("ADB 反向隧道已关闭")
        val ssl = sslSocket ?: throw IOException("尚未调用 connectAndRegisterHost")
        val input = bufferedInput ?: throw IOException("尚未初始化中继输入流")
        onClosedCallback = onClosed

        val safePairTimeout = pairTimeoutMs.coerceIn(1_000, 120_000)
        try {
            ssl.soTimeout = safePairTimeout
            val reply = RemoteTunnelProtocol.readHandshakeReply(input)
            if (!reply.ok || !reply.paired) {
                val reason = reply.errorMessage.ifBlank { reply.errorCode.ifBlank { "RELAY_REJECTED" } }
                throw IOException("中继配对被拒绝：$reason")
            }
            if (closed.get()) {
                throw IOException("ADB 反向隧道在配对期间已关闭")
            }
            sidValue = reply.sid
            lastInboundAtMs = System.currentTimeMillis()
            ssl.soTimeout = READ_IDLE_TIMEOUT_MS
            paired.set(true)

            ioPool.execute { runRelayWriter(ssl) }
            ioPool.execute { runRelayReader(ssl, input) }
            scheduler.scheduleAtFixedRate(
                { runKeepaliveAndWatchdog() },
                KEEPALIVE_INTERVAL_MS,
                KEEPALIVE_INTERVAL_MS,
                TimeUnit.MILLISECONDS,
            )
            CatLinkDiagLogger.log(
                "INFO",
                "AdbTunnel",
                "ADB reverse tunnel paired sid=$sidValue node=$selectedNodeIdValue allowedPorts=$allowedPorts"
            )
        } catch (t: Throwable) {
            val reason = t.message?.ifBlank { null } ?: t.javaClass.simpleName
            closeWithReason("pair_failed:$reason")
            if (t is IOException) throw t
            throw IOException("等待中继配对失败：$reason", t)
        }
    }

    @SuppressLint("CustomX509TrustManager")
    @Throws(IOException::class)
    private fun connectAndVerifyPinnedTls(
        relayHost: String,
        relayPort: Int,
        relaySni: String,
        expectedCertSha256: String,
        connectTimeoutMs: Int,
    ): Pair<Socket, SSLSocket> {
        val pinnedTrustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                throw CertificateException("Client certificate auth not used")
            }

            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull()
                    ?: throw CertificateException("CERT_PIN_MISSING: empty certificate chain")
                val actualPin = RemoteTunnelProtocol.sha256Hex(leaf.encoded)
                if (!RemoteTunnelProtocol.constantTimeEquals(actualPin, expectedCertSha256)) {
                    throw CertificateException(
                        "CERT_PIN_MISMATCH: expected=${expectedCertSha256.take(12)} actual=${actualPin.take(12)}"
                    )
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf<TrustManager>(pinnedTrustManager), SecureRandom())

        val raw = Socket()
        connectingRawSocket = raw
        var ssl: SSLSocket? = null
        try {
            if (closed.get()) throw IOException("ADB 反向隧道已取消")
            raw.tcpNoDelay = true
            raw.soTimeout = connectTimeoutMs
            raw.connect(InetSocketAddress(relayHost, relayPort), connectTimeoutMs)
            if (closed.get()) throw IOException("Cancelled before TLS wrap")

            val wrapped = ctx.socketFactory.createSocket(raw, relaySni, relayPort, true) as SSLSocket
            ssl = wrapped
            wrapped.tcpNoDelay = true
            wrapped.soTimeout = connectTimeoutMs

            val supported = wrapped.supportedProtocols.toSet()
            val preferred = when {
                "TLSv1.3" in supported -> arrayOf("TLSv1.3")
                "TLSv1.2" in supported -> arrayOf("TLSv1.2")
                else -> wrapped.enabledProtocols
            }
            wrapped.enabledProtocols = preferred

            val params = wrapped.sslParameters
            params.serverNames = listOf(SNIHostName(relaySni))
            wrapped.sslParameters = params

            wrapped.startHandshake()

            val leaf = wrapped.session?.peerCertificates?.firstOrNull() as? X509Certificate
                ?: throw SSLPeerUnverifiedException("CERT_PIN_MISSING: relay presented no X509 certificate")
            val actualPin = RemoteTunnelProtocol.sha256Hex(leaf.encoded)
            if (!RemoteTunnelProtocol.constantTimeEquals(actualPin, expectedCertSha256)) {
                throw SSLPeerUnverifiedException(
                    "CERT_PIN_MISMATCH: expected=${expectedCertSha256.take(12)} actual=${actualPin.take(12)}"
                )
            }
            return raw to wrapped
        } catch (t: Throwable) {
            try {
                ssl?.close()
            } catch (_: Exception) {
            }
            try {
                raw.close()
            } catch (_: Exception) {
            }
            if (t is IOException) throw t
            throw IOException("TLS 1.3 钉扎握手失败：${t.message ?: t.javaClass.simpleName}", t)
        } finally {
            if (connectingRawSocket === raw) {
                connectingRawSocket = null
            }
        }
    }

    private fun runRelayWriter(ssl: SSLSocket) {
        var exitReason = "writer_eof"
        try {
            val out = ssl.outputStream
            while (!closed.get() && !ssl.isClosed) {
                val frame = queue.takeNext() ?: break
                out.write(frame)
                out.flush()
            }
        } catch (e: IOException) {
            exitReason = "writer_io:${e.message ?: e.javaClass.simpleName}"
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            exitReason = "writer_err:${t.javaClass.simpleName}"
        } finally {
            closeWithReason(exitReason)
        }
    }

    private fun runRelayReader(ssl: SSLSocket, input: BufferedInputStream) {
        val hdrScratch = ByteArray(5)
        var exitReason = "relay_eof"
        try {
            while (!closed.get() && !ssl.isClosed) {
                val frame = RemoteTunnelProtocol.readRelayFrame(input, hdrScratch) ?: break
                lastInboundAtMs = System.currentTimeMillis()
                when (frame.flags) {
                    RemoteTunnelProtocol.FLAG_PONG -> {
                        // Inbound timestamp already refreshed above
                    }
                    RemoteTunnelProtocol.FLAG_PING -> {
                        if (frame.payload.size <= RemoteTunnelProtocol.MAX_PING_PAYLOAD_BYTES) {
                            val pong = RemoteTunnelProtocol.encodeRelayFrame(
                                RemoteTunnelProtocol.FLAG_PONG,
                                frame.payload,
                            )
                            queue.tryEnqueueHigh(pong)
                        }
                    }
                    RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                    RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE -> {
                        val mux = RemoteTunnelProtocol.decodeMuxPayload(frame.payload) ?: continue
                        dispatchInboundMux(mux)
                    }
                    else -> {
                        // Ignore unknown outer flags safely
                    }
                }
            }
        } catch (e: IOException) {
            exitReason = "reader_io:${e.message ?: e.javaClass.simpleName}"
            if (!closed.get()) {
                CatLinkDiagLogger.log("WARN", "AdbTunnel", "ADB relay reader closed: ${e.message}")
            }
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            exitReason = "reader_err:${t.javaClass.simpleName}"
            if (!closed.get()) {
                CatLinkDiagLogger.log("WARN", "AdbTunnel", "ADB relay reader error: ${t.javaClass.simpleName}: ${t.message}")
            }
        } finally {
            closeWithReason(exitReason)
        }
    }

    private fun dispatchInboundMux(mux: RemoteTunnelProtocol.MuxFrame) {
        when (mux.op) {
            RemoteTunnelProtocol.MUX_OP_TCP_OPEN -> {
                handleInboundTcpOpen(mux.targetPort, mux.streamId)
            }
            RemoteTunnelProtocol.MUX_OP_TCP_DATA -> {
                val entry = tcpStreams[mux.streamId] ?: return
                if (entry.targetPort != mux.targetPort) return
                if (mux.body.isEmpty() || entry.fullyClosed.get()) return
                val enqueued = try {
                    entry.outboundQueue.offer(mux.body, STREAM_WRITE_OFFER_TIMEOUT_MS, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    Thread.currentThread().interrupt()
                    false
                }
                if (!enqueued) {
                    CatLinkDiagLogger.log(
                        "WARN",
                        "AdbTunnel",
                        "ADB stream=${mux.streamId} write queue backpressure timeout; closing stream"
                    )
                    closeLocalTcpFully(mux.streamId, entry, notifyRemote = true)
                }
            }
            RemoteTunnelProtocol.MUX_OP_TCP_CLOSE -> {
                val entry = tcpStreams[mux.streamId] ?: return
                entry.remoteHalfClosed.set(true)
                if (!entry.outboundQueue.offer(TCP_EOF_SENTINEL)) {
                    closeLocalTcpFully(mux.streamId, entry, notifyRemote = false)
                }
            }
            RemoteTunnelProtocol.MUX_OP_UDP_DGRAM -> {
                // ADB is strictly TCP-only; discard any UDP datagrams unconditionally
            }
        }
    }

    private fun handleInboundTcpOpen(targetPort: Int, streamId: Int) {
        if (targetPort !in 1..65535) return
        // Strict loopback allowlist & stream concurrency gate
        if (targetPort !in allowedPorts ||
            tcpStreams.size >= MAX_ADB_TCP_STREAMS ||
            tcpStreams.containsKey(streamId)
        ) {
            sendMuxNonBlocking(RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, targetPort, streamId)
            return
        }

        val entry = LocalAdbStream(targetPort = targetPort)
        val existing = tcpStreams.putIfAbsent(streamId, entry)
        if (existing != null) {
            sendMuxNonBlocking(RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, targetPort, streamId)
            return
        }
        if (tcpStreams.size > MAX_ADB_TCP_STREAMS || closed.get()) {
            tcpStreams.remove(streamId, entry)
            sendMuxNonBlocking(RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, targetPort, streamId)
            return
        }

        try {
            ioPool.execute {
                connectAndPumpLocalAdbStream(streamId, entry)
            }
        } catch (_: RejectedExecutionException) {
            closeLocalTcpFully(streamId, entry, notifyRemote = false)
        }
    }

    private fun connectAndPumpLocalAdbStream(streamId: Int, entry: LocalAdbStream) {
        if (closed.get() || entry.fullyClosed.get()) {
            closeLocalTcpFully(streamId, entry, notifyRemote = false)
            return
        }
        val localSock = Socket()
        try {
            localSock.tcpNoDelay = true
            localSock.connect(
                InetSocketAddress(InetAddress.getByName("127.0.0.1"), entry.targetPort),
                LOCAL_TCP_CONNECT_TIMEOUT_MS,
            )
            if (!entry.socketRef.compareAndSet(null, localSock)) {
                try {
                    localSock.close()
                } catch (_: Exception) {
                }
                return
            }
            if (closed.get() || entry.fullyClosed.get()) {
                try {
                    entry.socketRef.getAndSet(null)?.close()
                } catch (_: Exception) {
                }
                try {
                    localSock.close()
                } catch (_: Exception) {
                }
                closeLocalTcpFully(streamId, entry, notifyRemote = false)
                return
            }
            try {
                ioPool.execute { pumpRelayToLocalTcp(streamId, entry, localSock) }
            } catch (_: RejectedExecutionException) {
                try {
                    entry.socketRef.getAndSet(null)?.close()
                } catch (_: Exception) {
                }
                try {
                    localSock.close()
                } catch (_: Exception) {
                }
                closeLocalTcpFully(streamId, entry, notifyRemote = false)
                return
            }
            pumpLocalTcpToRelay(streamId, entry, localSock)
        } catch (e: IOException) {
            val nowMs = System.currentTimeMillis()
            val prevWarn = lastLocalConnectWarnAtMs.get()
            if (!closed.get() && nowMs - prevWarn >= 3_000L && lastLocalConnectWarnAtMs.compareAndSet(prevWarn, nowMs)) {
                CatLinkDiagLogger.log(
                    "WARN",
                    "AdbTunnel",
                    "Local ADB connect 127.0.0.1:${entry.targetPort} failed (stream=$streamId): ${e.javaClass.simpleName}: ${e.message}"
                )
            }
            try {
                entry.socketRef.getAndSet(null)?.close()
            } catch (_: Exception) {
            }
            try {
                localSock.close()
            } catch (_: Exception) {
            }
            closeLocalTcpFully(streamId, entry, notifyRemote = true)
        }
    }

    private fun pumpLocalTcpToRelay(streamId: Int, entry: LocalAdbStream, localSock: Socket) {
        val buf = ByteArray(16_384)
        var abnormalError = false
        try {
            val input = localSock.inputStream
            while (!closed.get() && !entry.fullyClosed.get() && !localSock.isClosed) {
                val n = input.read(buf)
                if (n < 0) break
                if (n > 0) {
                    sendMuxBlocking(
                        op = RemoteTunnelProtocol.MUX_OP_TCP_DATA,
                        targetPort = entry.targetPort,
                        streamId = streamId,
                        body = buf,
                        bodyOffset = 0,
                        bodyLength = n,
                    )
                }
            }
        } catch (_: IOException) {
            abnormalError = true
        } finally {
            entry.localHalfClosed.set(true)
            // Always send our side's TCP FIN back to the peer (even if remote already half-closed)
            notifyRemoteCloseOnce(streamId, entry)
            if (abnormalError || entry.remoteHalfClosed.get()) {
                closeLocalTcpFully(streamId, entry, notifyRemote = false)
            } else {
                scheduleTcpLingerClose(streamId, entry)
            }
        }
    }

    private fun pumpRelayToLocalTcp(streamId: Int, entry: LocalAdbStream, localSock: Socket) {
        try {
            val out = localSock.outputStream
            while (!closed.get() && !entry.fullyClosed.get() && !localSock.isClosed) {
                val chunk = entry.outboundQueue.take()
                if (chunk === TCP_EOF_SENTINEL) {
                    try {
                        if (!localSock.isClosed && !localSock.isOutputShutdown) {
                            out.flush()
                            localSock.shutdownOutput()
                        }
                    } catch (_: IOException) {
                    }
                    if (entry.localHalfClosed.get()) {
                        closeLocalTcpFully(streamId, entry, notifyRemote = false)
                    } else {
                        scheduleTcpLingerClose(streamId, entry)
                    }
                    return
                }
                if (chunk.isNotEmpty()) {
                    out.write(chunk)
                    out.flush()
                }
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (_: IOException) {
            closeLocalTcpFully(streamId, entry, notifyRemote = !entry.remoteHalfClosed.get())
        }
    }

    private fun scheduleTcpLingerClose(streamId: Int, entry: LocalAdbStream) {
        if (closed.get() || entry.fullyClosed.get()) return
        try {
            scheduler.schedule(
                { closeLocalTcpFully(streamId, entry, notifyRemote = false) },
                TCP_HALF_CLOSE_LINGER_MS,
                TimeUnit.MILLISECONDS,
            )
        } catch (_: Exception) {
            closeLocalTcpFully(streamId, entry, notifyRemote = false)
        }
    }

    private fun notifyRemoteCloseOnce(streamId: Int, entry: LocalAdbStream) {
        if (!closed.get() && entry.localCloseNotified.compareAndSet(false, true)) {
            sendMuxNonBlocking(RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, entry.targetPort, streamId)
        }
    }

    private fun closeLocalTcpFully(streamId: Int, entry: LocalAdbStream, notifyRemote: Boolean) {
        if (!entry.fullyClosed.compareAndSet(false, true)) return
        tcpStreams.remove(streamId, entry)
        entry.outboundQueue.clear()
        entry.outboundQueue.offer(TCP_EOF_SENTINEL)
        if (notifyRemote) {
            notifyRemoteCloseOnce(streamId, entry)
        }
        val sock = entry.socketRef.getAndSet(null)
        try {
            sock?.close()
        } catch (_: Exception) {
        }
    }

    private fun runKeepaliveAndWatchdog() {
        if (closed.get()) return
        val silentMs = System.currentTimeMillis() - lastInboundAtMs
        if (silentMs > WATCHDOG_DEAD_MS) {
            CatLinkDiagLogger.log(
                "WARN",
                "AdbTunnel",
                "ADB tunnel silent for ${silentMs}ms; closing dead socket"
            )
            closeWithReason("watchdog_timeout")
            return
        }
        val key = "adb${pingCounter.incrementAndGet()}"
        val frame = RemoteTunnelProtocol.encodeRelayFrame(
            RemoteTunnelProtocol.FLAG_PING,
            key.toByteArray(Charsets.UTF_8),
        )
        queue.tryEnqueueHigh(frame)
    }

    private fun sendMuxBlocking(
        op: Byte,
        targetPort: Int,
        streamId: Int,
        body: ByteArray? = null,
        bodyOffset: Int = 0,
        bodyLength: Int = body?.size ?: 0,
    ) {
        if (closed.get()) return
        val frame = RemoteTunnelProtocol.encodeMuxRelayFrame(
            flags = RemoteTunnelProtocol.FLAG_HIGH_PRIO,
            op = op,
            targetPort = targetPort,
            streamId = streamId,
            body = body,
            bodyOffset = bodyOffset,
            bodyLength = bodyLength,
        )
        queue.enqueue(RemoteTunnelProtocol.FLAG_HIGH_PRIO, frame)
    }

    private fun sendMuxNonBlocking(op: Byte, targetPort: Int, streamId: Int) {
        if (closed.get() || targetPort !in 1..65535) return
        val frame = RemoteTunnelProtocol.encodeMuxRelayFrame(
            flags = RemoteTunnelProtocol.FLAG_HIGH_PRIO,
            op = op,
            targetPort = targetPort,
            streamId = streamId,
        )
        queue.tryEnqueueHigh(frame)
    }

    override fun close() {
        closeWithReason("closed")
    }

    private fun closeWithReason(reason: String) {
        if (!closed.compareAndSet(false, true)) return
        paired.set(false)
        queue.close()
        try {
            scheduler.shutdownNow()
        } catch (_: Exception) {
        }
        for ((streamId, entry) in tcpStreams.entries) {
            closeLocalTcpFully(streamId, entry, notifyRemote = false)
        }
        tcpStreams.clear()
        try {
            connectingRawSocket?.close()
        } catch (_: Exception) {
        }
        connectingRawSocket = null
        try {
            sslSocket?.close()
        } catch (_: Exception) {
        }
        sslSocket = null
        bufferedInput = null
        try {
            rawSocket?.close()
        } catch (_: Exception) {
        }
        rawSocket = null
        try {
            ioPool.shutdownNow()
        } catch (_: Exception) {
        }
        CatLinkDiagLogger.log("INFO", "AdbTunnel", "Closed ADB reverse tunnel sid=$sidValue reason=$reason")
        val cb = onClosedCallback
        onClosedCallback = null
        if (cb != null) {
            try {
                cb.invoke(reason)
            } catch (_: Throwable) {
            }
        }
    }

    companion object {
        const val MAX_ADB_TCP_STREAMS = 32
        private const val LOCAL_TCP_CONNECT_TIMEOUT_MS = 3_000
        private const val STREAM_WRITE_QUEUE_CAPACITY = 256
        private const val STREAM_WRITE_OFFER_TIMEOUT_MS = 2_000L
        private const val KEEPALIVE_INTERVAL_MS = 25_000L
        private const val WATCHDOG_DEAD_MS = 60_000L
        private const val READ_IDLE_TIMEOUT_MS = 65_000
        private const val TCP_HALF_CLOSE_LINGER_MS = 2_000L
        private val TCP_EOF_SENTINEL = ByteArray(0)
    }
}
