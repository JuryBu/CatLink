package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import io.github.jurybu.catlink.CatLinkDiagLogger
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.Closeable
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

/**
 * Pure user-space zero-TUN transport resolver & Stage 4 5G TCP 443 multiplexed tunnel proxy.
 *
 * Hardening highlights (R2 adversarial review closed):
 * - Zero Android `VpnService`, zero routing changes -> 100% coexists with VPN/proxy apps.
 * - Lock-free network I/O with immediate `inFlightSession` cancellation on `close()`, plus
 *   process-wide singleton port ownership so rapid Activity re-entry never hits BindException.
 * - Leaf certificate DER SHA-256 constant-time pinning enforced INSIDE `X509TrustManager` AND
 *   re-asserted after `startHandshake()` before any application byte is written.
 * - Bounded `consumedTickets` set + `capKbps` bitrate-raise check + `effectiveSpec` hand-back.
 * - Graceful TCP half-close (`shutdownOutput()` + 2s linger) + per-stream bounded async write
 *   queue so short-lived HTTP/RTSP responses never get truncated by TCP RST and slow TCP streams
 *   never stall UDP video/input dispatch or deadlock `runRelayReader`.
 * - 128 KiB buffered reader + 65s socket read timeout + 60s inbound watchdog to kill silent 5G
 *   half-open dead tunnels instead of falsely reusing them.
 */
class RemoteTunnelProxy : Closeable {

    data class ResolvedEndpoint(
        val host: String,
        val httpPort: Int,
        val httpsPort: Int,
        val effectiveTransport: RemoteSessionConfig.TransportKind,
        val statusHint: String,
        val effectiveSpec: RemoteSessionConfig.SessionLaunchSpec,
    )

    private val stateLock = Any()
    private val permanentlyClosed = AtomicBoolean(false)

    @Volatile
    private var activeSession: RelayTunnelSession? = null

    @Volatile
    private var inFlightSession: RelayTunnelSession? = null

    private val consumedTickets = LinkedHashSet<String>()

    fun lastTunnelRttMs(): Int = activeSession?.lastRttMs() ?: -1

    fun isRelayTunnelActive(): Boolean = activeSession?.isAlive() == true

    /**
     * Resolves endpoint for LAN or establishes/reuses a Stage 4 pure user-space 443 relay tunnel.
     * Performs all blocking network I/O strictly outside `stateLock` so `close()` cancels instantly.
     */
    @Throws(IOException::class)
    fun resolveOrStart(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        freshSpecProvider: ((RemoteSessionConfig.SessionLaunchSpec) -> RemoteSessionConfig.SessionLaunchSpec?)? = null,
    ): ResolvedEndpoint {
        if (permanentlyClosed.get()) {
            throw IOException("远控隧道已关闭")
        }
        if (spec.transport == RemoteSessionConfig.TransportKind.LAN) {
            closeActiveOnly()
            CatLinkDiagLogger.log(
                "INFO",
                "RemoteTunnel",
                "Using direct LAN transport -> ${spec.hostAddress}:${spec.httpPort}/${spec.httpsPort}"
            )
            return ResolvedEndpoint(
                host = spec.hostAddress,
                httpPort = spec.httpPort,
                httpsPort = spec.httpsPort,
                effectiveTransport = RemoteSessionConfig.TransportKind.LAN,
                statusHint = "局域网直连（零中转损耗）",
                effectiveSpec = spec,
            )
        }

        // 1. Fast path: reuse live 443 tunnel if healthy and cap_kbps covers requested bitrate
        synchronized(stateLock) {
            if (permanentlyClosed.get()) throw IOException("远控隧道已关闭")
            val existing = activeSession
            val bitrateFitsCap = existing != null &&
                (existing.capKbps <= 0 || spec.effectiveBitrateKbps() <= existing.capKbps)
            if (existing != null &&
                existing.isAlive() &&
                existing.deviceId == spec.deviceId &&
                existing.httpPort == spec.httpPort &&
                existing.httpsPort == spec.httpsPort &&
                bitrateFitsCap
            ) {
                val clampedReuseSpec = clampSpecToRelayCap(spec, existing.capKbps)
                CatLinkDiagLogger.log(
                    "INFO",
                    "RemoteTunnel",
                    "Reusing live 443 relay tunnel sid=${existing.sid} cap=${existing.capKbps}kbps bitrate=${clampedReuseSpec.bitrateKbps}kbps"
                )
                return ResolvedEndpoint(
                    host = "127.0.0.1",
                    httpPort = spec.httpPort,
                    httpsPort = spec.httpsPort,
                    effectiveTransport = RemoteSessionConfig.TransportKind.RELAY_443,
                    statusHint = "云阵列 443 加密隧道（复连）",
                    effectiveSpec = clampedReuseSpec,
                )
            }
        }

        // 2. Release our previous session AND any lingering process-wide loopback owner BEFORE refreshing/binding
        closeActiveOnly()
        releaseProcessGlobalSession()

        // 3. Determine whether single-use ticket needs refresh (never inside stateLock!)
        var effectiveSpec = spec
        val needsFreshTicket = synchronized(stateLock) {
            effectiveSpec.ticket.isBlank() ||
                consumedTickets.contains(effectiveSpec.ticket.trim()) ||
                effectiveSpec.relayHost.isBlank() ||
                effectiveSpec.relayCertSha256.isBlank()
        }
        if (needsFreshTicket && freshSpecProvider != null) {
            val refreshed = freshSpecProvider.invoke(effectiveSpec)
                ?: throw IOException("刷新 5G 443 远控票据失败（主机隧道未就绪或网络异常），请重试")
            effectiveSpec = refreshed
        }
        if (permanentlyClosed.get()) {
            throw IOException("远控隧道已取消")
        }

        val relayHost = effectiveSpec.relayHost.ifBlank { effectiveSpec.hostAddress }.trim()
        val relayPort = effectiveSpec.relayPort.coerceIn(1, 65535)
        val relaySni = effectiveSpec.relaySni.ifBlank { DEFAULT_RELAY_SNI }.trim()
        val relayPin = RemoteTunnelProtocol.normalizePinHex(effectiveSpec.relayCertSha256)
        val ticket = effectiveSpec.ticket.trim()

        if (relayHost.isEmpty()) {
            throw IOException("缺少 5G 443 中继节点地址，请返回设备页重新刷新")
        }
        if (!RemoteTunnelProtocol.isValidSniHostname(relaySni)) {
            throw IOException("5G 443 中继 SNI 配置无效：$relaySni")
        }
        if (relayPin == null) {
            throw IOException("缺少 5G 443 中继证书指纹（cert_sha256），拒绝非钉扎连接")
        }
        if (ticket.isEmpty()) {
            throw IOException("缺少 5G 443 会话票据（ticket），请重新进入桌面")
        }

        val session = RelayTunnelSession(
            deviceId = effectiveSpec.deviceId,
            relayHost = relayHost,
            relayPort = relayPort,
            relaySni = relaySni,
            expectedCertSha256 = relayPin,
            ticket = ticket,
            httpPort = effectiveSpec.httpPort,
            httpsPort = effectiveSpec.httpsPort,
        )

        synchronized(stateLock) {
            if (permanentlyClosed.get()) {
                throw IOException("远控隧道已取消")
            }
            if (consumedTickets.size >= 32) {
                consumedTickets.iterator().let { it.next(); it.remove() }
            }
            consumedTickets.add(ticket)
            inFlightSession = session
        }

        try {
            // Re-ensure no racing sibling Activity grabbed loopback ports while we refreshed ticket
            releaseProcessGlobalSession()
            session.start()
        } catch (t: Throwable) {
            synchronized(stateLock) {
                if (inFlightSession === session) inFlightSession = null
            }
            session.close()
            if (t is IOException) throw t
            throw IOException("建立云阵列 443 远控隧道失败：${t.message ?: t.javaClass.simpleName}", t)
        }

        val published = synchronized(stateLock) {
            if (inFlightSession === session) inFlightSession = null
            if (permanentlyClosed.get()) {
                false
            } else {
                activeSession = session
                registerProcessGlobalSession(session)
                true
            }
        }
        if (!published) {
            session.close()
            throw IOException("远控会话已退出")
        }

        val clampedSpec = clampSpecToRelayCap(effectiveSpec, session.capKbps)
        CatLinkDiagLogger.log(
            "INFO",
            "RemoteTunnel",
            "Stage 4 443 tunnel paired sid=${session.sid} node=$relayHost:$relayPort sni=$relaySni cap=${session.capKbps}kbps bitrate=${clampedSpec.bitrateKbps}kbps"
        )
        return ResolvedEndpoint(
            host = "127.0.0.1",
            httpPort = clampedSpec.httpPort,
            httpsPort = clampedSpec.httpsPort,
            effectiveTransport = RemoteSessionConfig.TransportKind.RELAY_443,
            statusHint = "云阵列 443 加密隧道",
            effectiveSpec = clampedSpec,
        )
    }

    private fun closeActiveOnly() {
        val prevActive: RelayTunnelSession?
        val prevInFlight: RelayTunnelSession?
        synchronized(stateLock) {
            prevActive = activeSession
            activeSession = null
            prevInFlight = inFlightSession
            inFlightSession = null
        }
        prevInFlight?.close()
        prevActive?.close()
        if (prevActive != null) clearProcessGlobalSessionIfSame(prevActive)
    }

    override fun close() {
        permanentlyClosed.set(true)
        closeActiveOnly()
    }

    /**
     * Active user-space multiplexed relay tunnel session bound to `127.0.0.1`.
     * Exposed internally for deterministic JVM loopback integration tests.
     */
    internal class RelayTunnelSession(
        val deviceId: String,
        val relayHost: String,
        val relayPort: Int,
        val relaySni: String,
        val expectedCertSha256: String,
        val ticket: String,
        val httpPort: Int,
        val httpsPort: Int,
        private val tcpPortsOverride: List<Int>? = null,
        private val udpPortsOverride: List<Int>? = null,
        private val bindLoopbackPorts: Boolean = true,
        private val connectTimeoutMs: Int = 8_000,
        private val pairTimeoutMs: Int = 30_000,
    ) : Closeable {

        private val closed = AtomicBoolean(false)
        private val queue = RemoteTunnelProtocol.DualPriorityFrameQueue()
        private val nextTcpStreamId = AtomicInteger(1)
        private val lastRttMsRef = AtomicInteger(-1)
        private val pingCounter = AtomicLong(0L)
        private val pendingPings = ConcurrentHashMap<String, Long>()

        @Volatile
        private var lastInboundAtMs: Long = System.currentTimeMillis()

        private class LocalTcpEntry(
            val socket: Socket,
            val targetPort: Int,
        ) {
            val outboundQueue = ArrayBlockingQueue<ByteArray>(128)
            val remoteHalfClosed = AtomicBoolean(false)
            val localHalfClosed = AtomicBoolean(false)
            val fullyClosed = AtomicBoolean(false)
        }

        private data class LocalUdpEntry(
            val socket: DatagramSocket,
            val targetPort: Int,
            val peers: RemoteTunnelProtocol.UdpPeerTable = RemoteTunnelProtocol.UdpPeerTable(32),
        )

        private val tcpServers = ArrayList<ServerSocket>()
        private val tcpStreams = ConcurrentHashMap<Int, LocalTcpEntry>()
        private val udpEntries = ConcurrentHashMap<Int, LocalUdpEntry>()

        @Volatile
        private var rawSocket: Socket? = null

        @Volatile
        private var sslSocket: SSLSocket? = null

        @Volatile
        var sid: String = ""
            private set

        @Volatile
        var capKbps: Int = 0
            private set

        private val ioPool = Executors.newCachedThreadPool { r ->
            Thread(r, "catlink-tunnel-io").apply { isDaemon = true }
        }
        private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "catlink-tunnel-ka").apply { isDaemon = true }
        }

        fun isAlive(): Boolean {
            if (closed.get()) return false
            val s = sslSocket ?: return false
            if (s.isClosed) return false
            return (System.currentTimeMillis() - lastInboundAtMs) <= WATCHDOG_DEAD_MS
        }

        fun lastRttMs(): Int = lastRttMsRef.get()

        fun droppedVideoFrames(): Long = queue.droppedVideoFrames()

        @Throws(IOException::class)
        fun start() {
            if (closed.get()) throw IOException("Session closed before start")
            val ssl = connectAndVerifyPinnedTls()
            if (closed.get()) {
                try {
                    ssl.close()
                } catch (_: Exception) {
                }
                throw IOException("Session cancelled during TLS handshake")
            }
            sslSocket = ssl

            // 1. Role-bound stateless handshake (only after leaf cert SHA-256 pin verified inside TrustManager + post-check)
            ssl.soTimeout = pairTimeoutMs
            val hsBytes = RemoteTunnelProtocol.buildClientHandshakeBytes(ticket)
            ssl.outputStream.write(hsBytes)
            ssl.outputStream.flush()

            val bufferedIn = BufferedInputStream(ssl.inputStream, 128 * 1024)
            val reply = RemoteTunnelProtocol.readHandshakeReply(bufferedIn)
            if (!reply.ok || !reply.paired) {
                val reason = reply.errorMessage.ifBlank { reply.errorCode.ifBlank { "RELAY_REJECTED" } }
                throw IOException("中继配对被拒绝：$reason")
            }
            sid = reply.sid
            capKbps = reply.capKbps
            lastInboundAtMs = System.currentTimeMillis()
            // Bounded read timeout > 2x keepalive so silent cellular blackholes always break out
            ssl.soTimeout = READ_IDLE_TIMEOUT_MS

            // 2. Bind local loopback TCP & UDP ports for transparent Moonlight pass-through
            if (bindLoopbackPorts) {
                val tcpPorts = tcpPortsOverride ?: listOf(httpsPort, httpPort, 48010).distinct()
                val udpPorts = udpPortsOverride ?: RemoteTunnelProtocol.DEFAULT_UDP_PORTS
                for (port in tcpPorts) {
                    bindLoopbackTcpPort(port)
                }
                for (port in udpPorts) {
                    bindLoopbackUdpPort(port)
                }
            }

            if (closed.get()) {
                throw IOException("Session cancelled during loopback bind")
            }

            // 3. Start dedicated writer, buffered reader, and 25s keepalive + watchdog loops
            ioPool.execute { runRelayWriter(ssl) }
            ioPool.execute { runRelayReader(ssl, bufferedIn) }
            scheduler.scheduleAtFixedRate(
                { runKeepaliveAndWatchdog() },
                1_500L,
                KEEPALIVE_INTERVAL_MS,
                TimeUnit.MILLISECONDS,
            )
        }

        @SuppressLint("CustomX509TrustManager")
        @Throws(IOException::class)
        private fun connectAndVerifyPinnedTls(): SSLSocket {
            // Pin verification happens directly INSIDE TrustManager during TLS handshake AND is re-asserted below
            val pinnedTrustManager = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                    throw CertificateException("Client cert auth not used")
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
            ctx.init(null, arrayOf<javax.net.ssl.TrustManager>(pinnedTrustManager), SecureRandom())

            val raw = Socket()
            rawSocket = raw
            var ssl: SSLSocket? = null
            try {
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

                // Belt-and-suspenders post-handshake leaf DER SHA-256 verification
                val leaf = wrapped.session?.peerCertificates?.firstOrNull() as? X509Certificate
                    ?: throw SSLPeerUnverifiedException("CERT_PIN_MISSING: relay presented no X509 certificate")
                val actualPin = RemoteTunnelProtocol.sha256Hex(leaf.encoded)
                if (!RemoteTunnelProtocol.constantTimeEquals(actualPin, expectedCertSha256)) {
                    throw SSLPeerUnverifiedException(
                        "CERT_PIN_MISMATCH: expected=${expectedCertSha256.take(12)} actual=${actualPin.take(12)}"
                    )
                }
                return wrapped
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
            }
        }

        @Throws(IOException::class)
        private fun bindLoopbackTcpPort(port: Int) {
            val loopback = InetAddress.getByName("127.0.0.1")
            var lastErr: IOException? = null
            var bound: ServerSocket? = null
            for (attempt in 0 until 10) {
                if (closed.get()) throw IOException("Cancelled during TCP bind")
                try {
                    val srv = ServerSocket()
                    srv.reuseAddress = true
                    srv.bind(InetSocketAddress(loopback, port), 16)
                    bound = srv
                    break
                } catch (e: IOException) {
                    lastErr = e
                    try {
                        Thread.sleep(100L)
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        break
                    }
                }
            }
            val server = bound ?: throw IOException("本地回环 TCP 端口 $port 绑定失败：${lastErr?.message}", lastErr)
            synchronized(tcpServers) {
                if (closed.get()) {
                    try {
                        server.close()
                    } catch (_: Exception) {
                    }
                    throw IOException("Cancelled after TCP bind")
                }
                tcpServers.add(server)
            }
            ioPool.execute { acceptLoopbackTcp(server, port) }
        }

        private fun acceptLoopbackTcp(server: ServerSocket, targetPort: Int) {
            while (!closed.get() && !server.isClosed) {
                val clientSock = try {
                    server.accept()
                } catch (_: IOException) {
                    break
                }
                if (closed.get() || tcpStreams.size >= MAX_TCP_STREAMS) {
                    try {
                        clientSock.close()
                    } catch (_: Exception) {
                    }
                    continue
                }
                try {
                    clientSock.tcpNoDelay = true
                } catch (_: Exception) {
                }
                val streamId = allocateTcpStreamId()
                val entry = LocalTcpEntry(clientSock, targetPort)
                tcpStreams[streamId] = entry
                sendMux(RemoteTunnelProtocol.FLAG_HIGH_PRIO, RemoteTunnelProtocol.MUX_OP_TCP_OPEN, targetPort, streamId)
                ioPool.execute { pumpLocalTcpToRelay(streamId, entry) }
                ioPool.execute { pumpRelayToLocalTcp(streamId, entry) }
            }
        }

        private fun pumpLocalTcpToRelay(streamId: Int, entry: LocalTcpEntry) {
            val buf = ByteArray(16_384)
            var abnormalError = false
            try {
                val input = entry.socket.inputStream
                while (!closed.get() && !entry.socket.isClosed) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n > 0) {
                        sendMux(
                            flags = RemoteTunnelProtocol.FLAG_HIGH_PRIO,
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
                if (abnormalError || entry.remoteHalfClosed.get()) {
                    closeLocalTcpFully(streamId, entry, notifyRemote = !entry.remoteHalfClosed.get())
                } else {
                    // Graceful client write-EOF: notify remote host, keep downlink open for response tail
                    sendMuxNonBlocking(
                        RemoteTunnelProtocol.MUX_OP_TCP_CLOSE,
                        entry.targetPort,
                        streamId,
                    )
                    scheduleTcpLingerClose(streamId, entry)
                }
            }
        }

        /**
         * Dedicated per-stream writer draining `outboundQueue` into local loopback TCP socket.
         * Guarantees slow local consumers never stall `runRelayReader` and honors graceful
         * `shutdownOutput()` FIN before final close so short HTTP/RTSP responses never see RST.
         */
        private fun pumpRelayToLocalTcp(streamId: Int, entry: LocalTcpEntry) {
            try {
                val out = entry.socket.outputStream
                while (!closed.get() && !entry.fullyClosed.get()) {
                    val chunk = entry.outboundQueue.take()
                    if (chunk === TCP_EOF_SENTINEL) {
                        try {
                            if (!entry.socket.isClosed && !entry.socket.isOutputShutdown) {
                                out.flush()
                                entry.socket.shutdownOutput()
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

        private fun scheduleTcpLingerClose(streamId: Int, entry: LocalTcpEntry) {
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

        private fun closeLocalTcpFully(streamId: Int, entry: LocalTcpEntry, notifyRemote: Boolean) {
            if (!entry.fullyClosed.compareAndSet(false, true)) return
            tcpStreams.remove(streamId, entry)
            entry.outboundQueue.clear()
            entry.outboundQueue.offer(TCP_EOF_SENTINEL)
            if (notifyRemote && !closed.get()) {
                sendMuxNonBlocking(RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, entry.targetPort, streamId)
            }
            try {
                entry.socket.close()
            } catch (_: Exception) {
            }
        }

        @Throws(IOException::class)
        private fun bindLoopbackUdpPort(port: Int) {
            val loopback = InetAddress.getByName("127.0.0.1")
            var lastErr: IOException? = null
            var bound: DatagramSocket? = null
            for (attempt in 0 until 10) {
                if (closed.get()) throw IOException("Cancelled during UDP bind")
                var candidate: DatagramSocket? = null
                try {
                    val sock = DatagramSocket(null)
                    candidate = sock
                    sock.reuseAddress = true
                    var recvConfigured = false
                    var sendConfigured = false
                    for (bufBytes in UDP_SOCKET_BUF_CANDIDATES) {
                        if (!recvConfigured) {
                            try {
                                sock.receiveBufferSize = bufBytes
                                recvConfigured = true
                            } catch (_: Exception) {
                            }
                        }
                        if (!sendConfigured) {
                            try {
                                sock.sendBufferSize = bufBytes
                                sendConfigured = true
                            } catch (_: Exception) {
                            }
                        }
                        if (recvConfigured && sendConfigured) break
                    }
                    sock.bind(InetSocketAddress(loopback, port))
                    if (port == RemoteTunnelProtocol.DEFAULT_VIDEO_UDP_PORT) {
                        try {
                            CatLinkDiagLogger.log(
                                "INFO",
                                "RemoteTunnel",
                                "Video UDP loopback :$port buffers applied rx=${sock.receiveBufferSize}B tx=${sock.sendBufferSize}B"
                            )
                        } catch (_: Exception) {
                        }
                    }
                    bound = sock
                    break
                } catch (e: IOException) {
                    try {
                        candidate?.close()
                    } catch (_: Exception) {
                    }
                    lastErr = e
                    try {
                        Thread.sleep(100L)
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        break
                    }
                }
            }
            val sock = bound ?: throw IOException("本地回环 UDP 端口 $port 绑定失败：${lastErr?.message}", lastErr)
            val entry = LocalUdpEntry(socket = sock, targetPort = port)
            if (closed.get()) {
                try {
                    sock.close()
                } catch (_: Exception) {
                }
                throw IOException("Cancelled after UDP bind")
            }
            udpEntries[port] = entry
            if (closed.get()) {
                udpEntries.remove(port, entry)
                try {
                    sock.close()
                } catch (_: Exception) {
                }
                throw IOException("Cancelled after UDP publish")
            }
            ioPool.execute { pumpLocalUdpToRelay(entry) }
        }

        private fun pumpLocalUdpToRelay(entry: LocalUdpEntry) {
            val buf = ByteArray(RemoteTunnelProtocol.MAX_UDP_PAYLOAD_BYTES)
            // Client -> Host UDP carries ENet input, audio, and 20B VideoPingPayload auth probes:
            // always mark HIGH_PRIO so Apollo stream-start auth probes are never dropped!
            val outFlags = RemoteTunnelProtocol.FLAG_HIGH_PRIO
            while (!closed.get() && !entry.socket.isClosed) {
                val pkt = DatagramPacket(buf, buf.size)
                try {
                    entry.socket.receive(pkt)
                } catch (_: IOException) {
                    break
                }
                val len = pkt.length
                if (len <= 0 || len > RemoteTunnelProtocol.MAX_UDP_PAYLOAD_BYTES) continue
                val peer = entry.peers.getOrAllocate(pkt.address, pkt.port)
                sendMux(
                    flags = outFlags,
                    op = RemoteTunnelProtocol.MUX_OP_UDP_DGRAM,
                    targetPort = entry.targetPort,
                    streamId = peer.streamId,
                    body = pkt.data,
                    bodyOffset = pkt.offset,
                    bodyLength = len,
                )
            }
        }

        private fun runRelayWriter(ssl: SSLSocket) {
            try {
                val out = BufferedOutputStream(ssl.outputStream, 64 * 1024)
                while (!closed.get() && !ssl.isClosed) {
                    val first = queue.takeNext() ?: break
                    out.write(first)
                    var batchBytes = first.size
                    var count = 1
                    while (count < WRITE_COALESCE_MAX_FRAMES && batchBytes < WRITE_COALESCE_MAX_BYTES) {
                        val extra = queue.pollNextNonBlocking() ?: break
                        out.write(extra)
                        batchBytes += extra.size
                        count += 1
                    }
                    out.flush()
                }
            } catch (_: IOException) {
            } finally {
                close()
            }
        }

        private fun runRelayReader(ssl: SSLSocket, bufferedIn: BufferedInputStream) {
            try {
                Thread.currentThread().priority = Thread.MAX_PRIORITY
            } catch (_: Exception) {
            }
            val hdrScratch = ByteArray(5)
            val frame = RemoteTunnelProtocol.ReusableRelayFrame()
            val udpPacket = DatagramPacket(frame.payload, 0)
            try {
                while (!closed.get() && !ssl.isClosed) {
                    if (!RemoteTunnelProtocol.readRelayFrameInto(bufferedIn, frame, hdrScratch)) break
                    lastInboundAtMs = System.currentTimeMillis()
                    when (frame.flags) {
                        RemoteTunnelProtocol.FLAG_PONG -> {
                            val key = String(frame.payload, 0, frame.payloadLength, Charsets.UTF_8)
                            val sentAt = pendingPings.remove(key)
                            if (sentAt != null) {
                                val rtt = ((System.nanoTime() - sentAt) / 1_000_000L).toInt().coerceIn(0, 9999)
                                lastRttMsRef.set(rtt)
                            }
                        }
                        RemoteTunnelProtocol.FLAG_PING -> {
                            if (frame.payloadLength <= RemoteTunnelProtocol.MAX_PING_PAYLOAD_BYTES) {
                                val pong = RemoteTunnelProtocol.encodeRelayFrame(
                                    RemoteTunnelProtocol.FLAG_PONG,
                                    frame.payload,
                                    0,
                                    frame.payloadLength,
                                )
                                queue.tryEnqueueHigh(pong)
                            }
                        }
                        RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                        RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE -> {
                            if (frame.payloadLength < RemoteTunnelProtocol.MUX_HEADER_BYTES) continue
                            dispatchInboundMuxZeroCopy(frame, udpPacket)
                        }
                        else -> {
                            // Ignore unknown outer frame flags safely (aligned with Rust remote_relay.rs)
                        }
                    }
                }
            } catch (e: IOException) {
                if (!closed.get()) {
                    CatLinkDiagLogger.log("WARN", "RemoteTunnel", "443 relay reader closed: ${e.message}")
                }
            } finally {
                close()
            }
        }

        private fun dispatchInboundMuxZeroCopy(
            frame: RemoteTunnelProtocol.ReusableRelayFrame,
            udpPacket: DatagramPacket,
        ) {
            val op = frame.muxOp
            val targetPort = frame.muxTargetPort
            val streamId = frame.muxStreamId
            val bodyLen = frame.muxBodyLength
            when (op) {
                RemoteTunnelProtocol.MUX_OP_TCP_DATA -> {
                    val entry = tcpStreams[streamId] ?: return
                    if (bodyLen <= 0 || entry.fullyClosed.get()) return
                    val bodyCopy = frame.payload.copyOfRange(
                        RemoteTunnelProtocol.MUX_HEADER_BYTES,
                        frame.payloadLength,
                    )
                    // Non-blocking enqueue into per-stream writer queue; close slow stream if overflowing
                    if (!entry.outboundQueue.offer(bodyCopy)) {
                        CatLinkDiagLogger.log("WARN", "RemoteTunnel", "Slow local TCP stream=$streamId overflow; closing stream")
                        closeLocalTcpFully(streamId, entry, notifyRemote = true)
                    }
                }
                RemoteTunnelProtocol.MUX_OP_TCP_CLOSE -> {
                    val entry = tcpStreams[streamId] ?: return
                    entry.remoteHalfClosed.set(true)
                    // Enqueue graceful FIN sentinel after all queued tail bytes so short HTTP/RTSP never see RST
                    if (!entry.outboundQueue.offer(TCP_EOF_SENTINEL)) {
                        closeLocalTcpFully(streamId, entry, notifyRemote = false)
                    }
                }
                RemoteTunnelProtocol.MUX_OP_UDP_DGRAM -> {
                    val udp = udpEntries[targetPort] ?: return
                    val peer = udp.peers.lookupByStreamId(streamId) ?: return
                    if (bodyLen <= 0 || bodyLen > RemoteTunnelProtocol.MAX_UDP_PAYLOAD_BYTES) return
                    try {
                        udpPacket.setData(frame.payload, RemoteTunnelProtocol.MUX_HEADER_BYTES, bodyLen)
                        udpPacket.address = peer.address
                        udpPacket.port = peer.port
                        udp.socket.send(udpPacket)
                    } catch (_: IOException) {
                    }
                }
            }
        }

        private fun runKeepaliveAndWatchdog() {
            if (closed.get()) return
            val silentMs = System.currentTimeMillis() - lastInboundAtMs
            if (silentMs > WATCHDOG_DEAD_MS) {
                CatLinkDiagLogger.log("WARN", "RemoteTunnel", "443 tunnel silent for ${silentMs}ms; closing dead half-open socket")
                close()
                return
            }
            if (pendingPings.size > 8) {
                pendingPings.clear()
            }
            val key = "p${pingCounter.incrementAndGet()}"
            pendingPings[key] = System.nanoTime()
            val frame = RemoteTunnelProtocol.encodeRelayFrame(
                RemoteTunnelProtocol.FLAG_PING,
                key.toByteArray(Charsets.UTF_8),
            )
            // Non-blocking enqueue so keepalive scheduler can never stall on congested writer
            queue.tryEnqueueHigh(frame)
        }

        private fun sendMux(
            flags: Byte,
            op: Byte,
            targetPort: Int,
            streamId: Int,
            body: ByteArray? = null,
            bodyOffset: Int = 0,
            bodyLength: Int = body?.size ?: 0,
        ) {
            if (closed.get()) return
            val frame = RemoteTunnelProtocol.encodeMuxRelayFrame(
                flags = flags,
                op = op,
                targetPort = targetPort,
                streamId = streamId,
                body = body,
                bodyOffset = bodyOffset,
                bodyLength = bodyLength,
            )
            queue.enqueue(flags, frame)
        }

        private fun sendMuxNonBlocking(op: Byte, targetPort: Int, streamId: Int) {
            if (closed.get()) return
            val frame = RemoteTunnelProtocol.encodeMuxRelayFrame(
                flags = RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                op = op,
                targetPort = targetPort,
                streamId = streamId,
            )
            queue.tryEnqueueHigh(frame)
        }

        private fun allocateTcpStreamId(): Int {
            while (true) {
                val cur = nextTcpStreamId.get()
                val next = if (cur == Int.MAX_VALUE) 1 else cur + 1
                if (nextTcpStreamId.compareAndSet(cur, next)) return cur
            }
        }

        override fun close() {
            if (!closed.compareAndSet(false, true)) return
            queue.close()
            pendingPings.clear()
            try {
                scheduler.shutdownNow()
            } catch (_: Exception) {
            }
            synchronized(tcpServers) {
                for (srv in tcpServers) {
                    try {
                        srv.close()
                    } catch (_: Exception) {
                    }
                }
                tcpServers.clear()
            }
            for ((sidKey, entry) in tcpStreams.entries) {
                closeLocalTcpFully(sidKey, entry, notifyRemote = false)
            }
            tcpStreams.clear()
            for (udp in udpEntries.values) {
                try {
                    udp.socket.close()
                } catch (_: Exception) {
                }
                udp.peers.clear()
            }
            udpEntries.clear()
            // Close BOTH rawSocket & sslSocket so any in-flight connect/handshake/read unblocks immediately
            try {
                sslSocket?.close()
            } catch (_: Exception) {
            }
            sslSocket = null
            try {
                rawSocket?.close()
            } catch (_: Exception) {
            }
            rawSocket = null
            try {
                ioPool.shutdownNow()
            } catch (_: Exception) {
            }
            clearProcessGlobalSessionIfSame(this)
            CatLinkDiagLogger.log("INFO", "RemoteTunnel", "Closed Stage 4 443 relay session sid=$sid")
        }
    }

    companion object {
        const val DEFAULT_RELAY_SNI = "catremote-v1.internal"
        private const val KEEPALIVE_INTERVAL_MS = 25_000L
        private const val WATCHDOG_DEAD_MS = 60_000L
        private const val READ_IDLE_TIMEOUT_MS = 65_000
        private const val TCP_HALF_CLOSE_LINGER_MS = 2_000L
        private const val MAX_TCP_STREAMS = 32
        private const val WRITE_COALESCE_MAX_FRAMES = 32
        private const val WRITE_COALESCE_MAX_BYTES = 32 * 1024
        private val UDP_SOCKET_BUF_CANDIDATES = intArrayOf(
            4 * 1024 * 1024,
            2 * 1024 * 1024,
            1024 * 1024,
            512 * 1024,
        )
        private val TCP_EOF_SENTINEL = ByteArray(0)

        /**
         * Clamps the resolved launch spec's bitrate to the relay handshake's negotiated `cap_kbps`
         * so a rate-limited relay node is never flooded with unthrottled video bitrate.
         */
        internal fun clampSpecToRelayCap(
            spec: RemoteSessionConfig.SessionLaunchSpec,
            capKbps: Int,
        ): RemoteSessionConfig.SessionLaunchSpec {
            if (capKbps <= 0) return spec
            val clamped = minOf(spec.effectiveBitrateKbps(), capKbps)
                .coerceAtLeast(RemoteSessionConfig.MIN_BITRATE_KBPS)
            return if (clamped == spec.bitrateKbps) spec else spec.copy(bitrateKbps = clamped)
        }

        // Process-wide singleton loopback port owner so rapid exit + re-entry never collides on 127.0.0.1 ports
        private val globalLock = Any()

        @Volatile
        private var globalOwner: RelayTunnelSession? = null

        private fun registerProcessGlobalSession(session: RelayTunnelSession) {
            val displaced: RelayTunnelSession?
            synchronized(globalLock) {
                displaced = if (globalOwner !== session) globalOwner else null
                globalOwner = session
            }
            displaced?.close()
        }

        private fun releaseProcessGlobalSession() {
            val prev: RelayTunnelSession?
            synchronized(globalLock) {
                prev = globalOwner
                globalOwner = null
            }
            prev?.close()
        }

        private fun clearProcessGlobalSessionIfSame(session: RelayTunnelSession) {
            synchronized(globalLock) {
                if (globalOwner === session) {
                    globalOwner = null
                }
            }
        }
    }
}
