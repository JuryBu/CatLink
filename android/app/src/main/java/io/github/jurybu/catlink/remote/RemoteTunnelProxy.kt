package io.github.jurybu.catlink.remote

import android.annotation.SuppressLint
import io.github.jurybu.catlink.CatLinkDiagLogger
import java.io.Closeable
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.security.cert.X509Certificate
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
 * Zero Android `VpnService`, zero routing-table changes -> 100% compatible with any VPN/proxy app
 * running simultaneously on the phone.
 *
 * - LAN mode: zero-overhead direct host:port pass-through.
 * - RELAY_443 / P2P mode:
 *   1. Connects to cloud relay `:443` with TLS 1.3 + SNI (`catremote-v1.internal`, no ALPN).
 *   2. Verifies leaf certificate DER SHA-256 == `relayCertSha256` in constant time BEFORE writing any byte.
 *   3. Completes stateless `CRMT1\0` role-bound ticket handshake (`role="client"`).
 *   4. Exposes local loopback `127.0.0.1` TCP (`47984/47989/48010`) and UDP (`47998/47999/48000/48002/48010`)
 *      listeners so `NvHTTP` & `moonlight-common-c` stream seamlessly through `127.0.0.1` with dual-priority
 *      video drop-oldest queuing and 25s keepalive Ping/Pong RTT measurement.
 */
class RemoteTunnelProxy : Closeable {

    data class ResolvedEndpoint(
        val host: String,
        val httpPort: Int,
        val httpsPort: Int,
        val effectiveTransport: RemoteSessionConfig.TransportKind,
        val statusHint: String,
    )

    private val lock = Any()

    @Volatile
    private var activeSession: RelayTunnelSession? = null

    private var consumedTicket: String = ""

    fun lastTunnelRttMs(): Int = activeSession?.lastRttMs() ?: -1

    fun isRelayTunnelActive(): Boolean = activeSession?.isAlive() == true

    /**
     * Resolves endpoint for LAN or establishes/reuses a Stage 4 pure user-space 443 relay tunnel.
     *
     * @param freshSpecProvider Optional callback invoked only when a previously consumed single-use
     *   relay ticket needs to be refreshed via Bridge `session/prepare { transport: "relay" }`.
     */
    @Throws(IOException::class)
    fun resolveOrStart(
        spec: RemoteSessionConfig.SessionLaunchSpec,
        freshSpecProvider: ((RemoteSessionConfig.SessionLaunchSpec) -> RemoteSessionConfig.SessionLaunchSpec?)? = null,
    ): ResolvedEndpoint {
        if (spec.transport == RemoteSessionConfig.TransportKind.LAN) {
            close()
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
            )
        }

        synchronized(lock) {
            val existing = activeSession
            if (existing != null &&
                existing.isAlive() &&
                existing.deviceId == spec.deviceId &&
                existing.httpPort == spec.httpPort &&
                existing.httpsPort == spec.httpsPort
            ) {
                CatLinkDiagLogger.log(
                    "INFO",
                    "RemoteTunnel",
                    "Reusing live 443 relay tunnel sid=${existing.sid} for ${spec.deviceId}"
                )
                return ResolvedEndpoint(
                    host = "127.0.0.1",
                    httpPort = spec.httpPort,
                    httpsPort = spec.httpsPort,
                    effectiveTransport = RemoteSessionConfig.TransportKind.RELAY_443,
                    statusHint = "双云 443 加密隧道（复连）",
                )
            }

            // Tear down stale session cleanly before binding loopback ports again
            existing?.close()
            activeSession = null

            var effectiveSpec = spec
            if ((effectiveSpec.ticket.isBlank() ||
                    effectiveSpec.ticket == consumedTicket ||
                    effectiveSpec.relayHost.isBlank() ||
                    effectiveSpec.relayCertSha256.isBlank()) &&
                freshSpecProvider != null
            ) {
                val refreshed = freshSpecProvider.invoke(effectiveSpec)
                if (refreshed != null) {
                    effectiveSpec = refreshed
                }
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

            consumedTicket = ticket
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
            try {
                session.start()
            } catch (t: Throwable) {
                session.close()
                if (t is IOException) throw t
                throw IOException("建立双云 443 远控隧道失败：${t.message ?: t.javaClass.simpleName}", t)
            }
            activeSession = session
            CatLinkDiagLogger.log(
                "INFO",
                "RemoteTunnel",
                "Stage 4 443 tunnel paired sid=${session.sid} node=$relayHost:$relayPort sni=$relaySni cap=${session.capKbps}kbps"
            )
            return ResolvedEndpoint(
                host = "127.0.0.1",
                httpPort = effectiveSpec.httpPort,
                httpsPort = effectiveSpec.httpsPort,
                effectiveTransport = RemoteSessionConfig.TransportKind.RELAY_443,
                statusHint = "双云 443 加密隧道",
            )
        }
    }

    override fun close() {
        val toClose: RelayTunnelSession?
        synchronized(lock) {
            toClose = activeSession
            activeSession = null
        }
        toClose?.close()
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

        private data class LocalTcpEntry(
            val socket: Socket,
            val targetPort: Int,
            val writeLock: Any = Any(),
        )

        private data class LocalUdpEntry(
            val socket: DatagramSocket,
            val targetPort: Int,
            val peers: RemoteTunnelProtocol.UdpPeerTable = RemoteTunnelProtocol.UdpPeerTable(32),
        )

        private val tcpServers = ArrayList<ServerSocket>()
        private val tcpStreams = ConcurrentHashMap<Int, LocalTcpEntry>()
        private val udpEntries = ConcurrentHashMap<Int, LocalUdpEntry>()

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

        fun isAlive(): Boolean = !closed.get() && sslSocket?.isClosed == false

        fun lastRttMs(): Int = lastRttMsRef.get()

        fun droppedVideoFrames(): Long = queue.droppedVideoFrames()

        @Throws(IOException::class)
        fun start() {
            val ssl = connectAndVerifyPinnedTls()
            sslSocket = ssl

            // 1. Role-bound stateless handshake (only after leaf certificate SHA-256 pin passes)
            ssl.soTimeout = pairTimeoutMs
            val hsBytes = RemoteTunnelProtocol.buildClientHandshakeBytes(ticket)
            ssl.outputStream.write(hsBytes)
            ssl.outputStream.flush()

            val reply = RemoteTunnelProtocol.readHandshakeReply(ssl.inputStream)
            if (!reply.ok || !reply.paired) {
                val reason = reply.errorMessage.ifBlank { reply.errorCode.ifBlank { "RELAY_REJECTED" } }
                throw IOException("中继配对被拒绝：$reason")
            }
            sid = reply.sid
            capKbps = reply.capKbps
            ssl.soTimeout = 0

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

            // 3. Start dedicated writer, reader, and 25s keepalive Ping loops
            ioPool.execute { runRelayWriter(ssl) }
            ioPool.execute { runRelayReader(ssl) }
            scheduler.scheduleAtFixedRate(
                { sendKeepalivePing() },
                1_500L,
                KEEPALIVE_INTERVAL_MS,
                TimeUnit.MILLISECONDS,
            )
        }

        @SuppressLint("TrustAllX509TrustManager", "CustomX509TrustManager")
        @Throws(IOException::class)
        private fun connectAndVerifyPinnedTls(): SSLSocket {
            // Certificate trust is strictly enforced immediately below via leaf DER SHA-256 constant-time pin
            val trustAll = arrayOf<javax.net.ssl.TrustManager>(object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {}
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            })
            val ctx = SSLContext.getInstance("TLS")
            ctx.init(null, trustAll, SecureRandom())

            val rawSock = Socket()
            try {
                rawSock.tcpNoDelay = true
                rawSock.soTimeout = connectTimeoutMs
                rawSock.connect(InetSocketAddress(relayHost, relayPort), connectTimeoutMs)
            } catch (e: IOException) {
                try {
                    rawSock.close()
                } catch (_: Exception) {
                }
                throw e
            }

            val ssl = ctx.socketFactory.createSocket(rawSock, relaySni, relayPort, true) as SSLSocket
            try {
                ssl.tcpNoDelay = true
                ssl.soTimeout = connectTimeoutMs
                val supported = ssl.supportedProtocols.toSet()
                val preferred = listOf("TLSv1.3", "TLSv1.2").filter { it in supported }
                if (preferred.isNotEmpty()) {
                    ssl.enabledProtocols = preferred.toTypedArray()
                }
                val params = ssl.sslParameters
                params.serverNames = listOf(SNIHostName(relaySni))
                ssl.sslParameters = params

                ssl.startHandshake()

                val leaf = ssl.session?.peerCertificates?.firstOrNull() as? X509Certificate
                    ?: throw SSLPeerUnverifiedException("CERT_PIN_MISSING: relay presented no X509 certificate")
                val actualPin = RemoteTunnelProtocol.sha256Hex(leaf.encoded)
                if (!RemoteTunnelProtocol.constantTimeEquals(actualPin, expectedCertSha256)) {
                    throw SSLPeerUnverifiedException(
                        "CERT_PIN_MISMATCH: expected=${expectedCertSha256.take(12)} actual=${actualPin.take(12)}"
                    )
                }
                return ssl
            } catch (t: Throwable) {
                try {
                    ssl.close()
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
            for (attempt in 0 until 4) {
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
            synchronized(tcpServers) { tcpServers.add(server) }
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
            }
        }

        private fun pumpLocalTcpToRelay(streamId: Int, entry: LocalTcpEntry) {
            val buf = ByteArray(16_384)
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
            } finally {
                if (tcpStreams.remove(streamId, entry)) {
                    sendMux(RemoteTunnelProtocol.FLAG_HIGH_PRIO, RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, entry.targetPort, streamId)
                }
                try {
                    entry.socket.close()
                } catch (_: Exception) {
                }
            }
        }

        @Throws(IOException::class)
        private fun bindLoopbackUdpPort(port: Int) {
            val loopback = InetAddress.getByName("127.0.0.1")
            var lastErr: IOException? = null
            var bound: DatagramSocket? = null
            for (attempt in 0 until 4) {
                try {
                    val sock = DatagramSocket(null)
                    sock.reuseAddress = true
                    try {
                        sock.receiveBufferSize = 2 * 1024 * 1024
                        sock.sendBufferSize = 2 * 1024 * 1024
                    } catch (_: Exception) {
                    }
                    sock.bind(InetSocketAddress(loopback, port))
                    bound = sock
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
            val sock = bound ?: throw IOException("本地回环 UDP 端口 $port 绑定失败：${lastErr?.message}", lastErr)
            val entry = LocalUdpEntry(socket = sock, targetPort = port)
            udpEntries[port] = entry
            ioPool.execute { pumpLocalUdpToRelay(entry) }
        }

        private fun pumpLocalUdpToRelay(entry: LocalUdpEntry) {
            val buf = ByteArray(RemoteTunnelProtocol.MAX_UDP_PAYLOAD_BYTES)
            val outFlags = if (entry.targetPort == RemoteTunnelProtocol.DEFAULT_VIDEO_UDP_PORT) {
                RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE
            } else {
                RemoteTunnelProtocol.FLAG_HIGH_PRIO
            }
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
                val out = ssl.outputStream
                while (!closed.get() && !ssl.isClosed) {
                    val frame = queue.takeNext() ?: break
                    out.write(frame)
                    out.flush()
                }
            } catch (_: IOException) {
            } finally {
                close()
            }
        }

        private fun runRelayReader(ssl: SSLSocket) {
            try {
                val input = ssl.inputStream
                while (!closed.get() && !ssl.isClosed) {
                    val frame = RemoteTunnelProtocol.readRelayFrame(input) ?: break
                    when (frame.flags) {
                        RemoteTunnelProtocol.FLAG_PONG -> {
                            val key = String(frame.payload, Charsets.UTF_8)
                            val sentAt = pendingPings.remove(key)
                            if (sentAt != null) {
                                val rtt = ((System.nanoTime() - sentAt) / 1_000_000L).toInt().coerceIn(0, 9999)
                                lastRttMsRef.set(rtt)
                            }
                        }
                        RemoteTunnelProtocol.FLAG_PING -> {
                            val pong = RemoteTunnelProtocol.encodeRelayFrame(RemoteTunnelProtocol.FLAG_PONG, frame.payload)
                            queue.enqueue(RemoteTunnelProtocol.FLAG_PONG, pong)
                        }
                        else -> {
                            val mux = RemoteTunnelProtocol.decodeMuxPayload(frame.payload) ?: continue
                            dispatchInboundMux(mux)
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

        private fun dispatchInboundMux(mux: RemoteTunnelProtocol.MuxFrame) {
            when (mux.op) {
                RemoteTunnelProtocol.MUX_OP_TCP_DATA -> {
                    val entry = tcpStreams[mux.streamId] ?: return
                    if (mux.body.isEmpty()) return
                    try {
                        synchronized(entry.writeLock) {
                            if (!entry.socket.isClosed) {
                                entry.socket.outputStream.write(mux.body)
                                entry.socket.outputStream.flush()
                            }
                        }
                    } catch (_: IOException) {
                        if (tcpStreams.remove(mux.streamId, entry)) {
                            sendMux(RemoteTunnelProtocol.FLAG_HIGH_PRIO, RemoteTunnelProtocol.MUX_OP_TCP_CLOSE, entry.targetPort, mux.streamId)
                        }
                        try {
                            entry.socket.close()
                        } catch (_: Exception) {
                        }
                    }
                }
                RemoteTunnelProtocol.MUX_OP_TCP_CLOSE -> {
                    val entry = tcpStreams.remove(mux.streamId) ?: return
                    try {
                        entry.socket.close()
                    } catch (_: Exception) {
                    }
                }
                RemoteTunnelProtocol.MUX_OP_UDP_DGRAM -> {
                    val udp = udpEntries[mux.targetPort] ?: return
                    val peer = udp.peers.lookupByStreamId(mux.streamId) ?: return
                    if (mux.body.isEmpty() || mux.body.size > RemoteTunnelProtocol.MAX_UDP_PAYLOAD_BYTES) return
                    try {
                        val pkt = DatagramPacket(mux.body, mux.body.size, peer.address, peer.port)
                        udp.socket.send(pkt)
                    } catch (_: IOException) {
                    }
                }
            }
        }

        private fun sendKeepalivePing() {
            if (closed.get()) return
            // Prune stale unacknowledged pings to keep map bounded
            if (pendingPings.size > 8) {
                pendingPings.clear()
            }
            val key = "p${pingCounter.incrementAndGet()}"
            pendingPings[key] = System.nanoTime()
            val frame = RemoteTunnelProtocol.encodeRelayFrame(
                RemoteTunnelProtocol.FLAG_PING,
                key.toByteArray(Charsets.UTF_8),
            )
            queue.enqueue(RemoteTunnelProtocol.FLAG_PING, frame)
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
            for (entry in tcpStreams.values) {
                try {
                    entry.socket.close()
                } catch (_: Exception) {
                }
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
            try {
                sslSocket?.close()
            } catch (_: Exception) {
            }
            sslSocket = null
            try {
                ioPool.shutdownNow()
            } catch (_: Exception) {
            }
            CatLinkDiagLogger.log("INFO", "RemoteTunnel", "Closed Stage 4 443 relay session sid=$sid")
        }
    }

    companion object {
        const val DEFAULT_RELAY_SNI = "catremote-v1.internal"
        private const val KEEPALIVE_INTERVAL_MS = 25_000L
        private const val MAX_TCP_STREAMS = 32
    }
}
