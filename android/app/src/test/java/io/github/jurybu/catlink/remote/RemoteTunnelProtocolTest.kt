package io.github.jurybu.catlink.remote

import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.math.BigInteger
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.Date
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket

class RemoteTunnelProtocolTest {

    @Test
    fun clientHandshakeEncodingMatchesCrmt1WireSpec() {
        val raw = RemoteTunnelProtocol.buildClientHandshakeBytes("tok_123.sig_abc")
        assertTrue(raw.size > 10)
        assertArrayEquals(RemoteTunnelProtocol.WIRE_MAGIC, raw.copyOfRange(0, 6))
        val jsonLen = ((raw[6].toInt() and 0xFF) shl 24) or
            ((raw[7].toInt() and 0xFF) shl 16) or
            ((raw[8].toInt() and 0xFF) shl 8) or
            (raw[9].toInt() and 0xFF)
        assertEquals(raw.size - 10, jsonLen)
        val json = String(raw, 10, jsonLen, Charsets.UTF_8)
        assertTrue(json.contains("\"role\":\"client\""))
        assertTrue(json.contains("\"ticket\":\"tok_123.sig_abc\""))

        val replyJson = """{"ok":true,"paired":true,"sid":"rsess_01","cap_kbps":18000}""".toByteArray(Charsets.UTF_8)
        val streamBuf = ByteArrayOutputStream().apply {
            write(0)
            write(0)
            write((replyJson.size ushr 8) and 0xFF)
            write(replyJson.size and 0xFF)
            write(replyJson)
        }
        val parsed = RemoteTunnelProtocol.readHandshakeReply(ByteArrayInputStream(streamBuf.toByteArray()))
        assertTrue(parsed.ok)
        assertTrue(parsed.paired)
        assertEquals("rsess_01", parsed.sid)
        assertEquals(18_000, parsed.capKbps)
    }

    @Test
    fun muxRelayFrameRoundTripsAndRejectsOversizedFrames() {
        val body = "GET /serverinfo HTTP/1.1\r\n\r\n".toByteArray(Charsets.UTF_8)
        val encoded = RemoteTunnelProtocol.encodeMuxRelayFrame(
            flags = RemoteTunnelProtocol.FLAG_HIGH_PRIO,
            op = RemoteTunnelProtocol.MUX_OP_TCP_DATA,
            targetPort = 47989,
            streamId = 42,
            body = body,
        )
        assertEquals(5 + 8 + body.size, encoded.size)

        val frame = RemoteTunnelProtocol.readRelayFrame(ByteArrayInputStream(encoded))
        assertNotNull(frame)
        assertEquals(RemoteTunnelProtocol.FLAG_HIGH_PRIO, frame!!.flags)

        val mux = RemoteTunnelProtocol.decodeMuxPayload(frame.payload)
        assertNotNull(mux)
        assertEquals(RemoteTunnelProtocol.MUX_OP_TCP_DATA, mux!!.op)
        assertEquals(47989, mux.targetPort)
        assertEquals(42, mux.streamId)
        assertArrayEquals(body, mux.body)

        assertNull(RemoteTunnelProtocol.readRelayFrame(ByteArrayInputStream(ByteArray(0))))

        val bogusHdr = byteArrayOf(0x00, 0x00, 0x02, 0x00, 0x00)
        try {
            RemoteTunnelProtocol.readRelayFrame(ByteArrayInputStream(bogusHdr))
            fail("Expected IOException for oversized relay frame")
        } catch (_: IOException) {
            // expected
        }
    }

    @Test
    fun dualPriorityQueueDrainsHighPriorityFirstEnforcesByteCapAndNonBlockingTry() {
        val q = RemoteTunnelProtocol.DualPriorityFrameQueue(
            maxVideoFrames = 3,
            maxVideoBytes = 1024,
            maxHighFrames = 4,
            maxHighBytes = 20,
        )
        for (i in 1..5) {
            assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE, byteArrayOf(i.toByte())))
        }
        assertEquals(2L, q.droppedVideoFrames())

        // High-priority non-blocking tryEnqueueHigh honors byte ceiling without deadlocking reader
        assertTrue(q.tryEnqueueHigh(ByteArray(12) { 7 }))
        assertTrue(q.tryEnqueueHigh(ByteArray(8) { 8 }))
        assertFalse("Expected non-blocking tryEnqueueHigh to reject when 20B cap is full", q.tryEnqueueHigh(ByteArray(5)))

        // High-priority frames must drain ahead of queued video
        assertEquals(12, q.takeNext()?.size)
        assertEquals(8, q.takeNext()?.size)
        assertArrayEquals(byteArrayOf(3), q.takeNext())
        assertArrayEquals(byteArrayOf(4), q.takeNext())
        assertArrayEquals(byteArrayOf(5), q.takeNext())

        q.close()
        assertFalse(q.tryEnqueueHigh(byteArrayOf(1)))
        assertNull(q.takeNext())
        assertNull(q.pollNextNonBlocking())
    }

    @Test
    fun defaultDualPriorityQueueAbsorbs200Packet2kIdrBurstWithoutDropsAndSupportsCoalescePoll() {
        val q = RemoteTunnelProtocol.DualPriorityFrameQueue()
        val samplePkt = ByteArray(1024 + 13) { 0x3C }
        for (i in 0 until 200) {
            assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE, samplePkt))
        }
        assertEquals(0L, q.droppedVideoFrames())

        // High-priority control frame must still preempt all 200 queued video packets
        val ctrl = byteArrayOf(0x00, 0x00, 0x00, 0x00, 0x01, 0x7F)
        assertTrue(q.tryEnqueueHigh(ctrl))
        assertArrayEquals(ctrl, q.pollNextNonBlocking())

        var drained = 0
        while (q.pollNextNonBlocking() != null) {
            drained += 1
        }
        assertEquals(200, drained)
        assertNull(q.pollNextNonBlocking())
        q.close()
    }

    @Test
    fun pollNextNonBlockingWakesBlockedHighPriorityProducerAndReclaimsBytes() {
        val q = RemoteTunnelProtocol.DualPriorityFrameQueue(
            maxVideoFrames = 4,
            maxVideoBytes = 1024,
            maxHighFrames = 2,
            maxHighBytes = 16,
        )
        assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_HIGH_PRIO, ByteArray(10) { 1 }))
        assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_HIGH_PRIO, ByteArray(6) { 2 }))

        val producerStarted = CountDownLatch(1)
        val producerFinished = CountDownLatch(1)
        val producer = Thread {
            producerStarted.countDown()
            assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_HIGH_PRIO, ByteArray(8) { 3 }))
            producerFinished.countDown()
        }.apply { isDaemon = true; start() }

        assertTrue(producerStarted.await(1, TimeUnit.SECONDS))
        Thread.sleep(25)
        assertEquals(1L, producerFinished.count)

        // Draining via pollNextNonBlocking must reclaim highBytes and signal notFullHigh
        assertEquals(10, q.pollNextNonBlocking()?.size)
        assertTrue("Blocked high-priority producer must wake after pollNextNonBlocking", producerFinished.await(2, TimeUnit.SECONDS))
        assertEquals(6, q.pollNextNonBlocking()?.size)
        assertEquals(8, q.pollNextNonBlocking()?.size)
        assertNull(q.pollNextNonBlocking())
        producer.join(1_000)
        q.close()
    }

    @Test
    fun readRelayFrameIntoReusesBufferAndClampsSpecToRelayCap() {
        val body = "ZERO_COPY_UDP_PAYLOAD".toByteArray(Charsets.UTF_8)
        val wire = RemoteTunnelProtocol.encodeMuxRelayFrame(
            flags = RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE,
            op = RemoteTunnelProtocol.MUX_OP_UDP_DGRAM,
            targetPort = 47998,
            streamId = 99,
            body = body,
        )
        val reusable = RemoteTunnelProtocol.ReusableRelayFrame()
        val input = ByteArrayInputStream(wire)
        assertTrue(RemoteTunnelProtocol.readRelayFrameInto(input, reusable))
        assertEquals(RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE, reusable.flags)
        assertEquals(RemoteTunnelProtocol.MUX_OP_UDP_DGRAM, reusable.muxOp)
        assertEquals(47998, reusable.muxTargetPort)
        assertEquals(99, reusable.muxStreamId)
        assertEquals(body.size, reusable.muxBodyLength)
        assertArrayEquals(
            body,
            reusable.payload.copyOfRange(RemoteTunnelProtocol.MUX_HEADER_BYTES, reusable.payloadLength),
        )
        assertFalse(RemoteTunnelProtocol.readRelayFrameInto(input, reusable))

        val spec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_test",
            deviceName = "Training",
            hostAddress = "203.0.113.10",
            transport = RemoteSessionConfig.TransportKind.RELAY_443,
            bitrateKbps = 20_000,
        )
        assertEquals(12_000, RemoteTunnelProxy.clampSpecToRelayCap(spec, 12_000).bitrateKbps)
        assertEquals(20_000, RemoteTunnelProxy.clampSpecToRelayCap(spec, 0).bitrateKbps)
        assertEquals(20_000, RemoteTunnelProxy.clampSpecToRelayCap(spec, 45_000).bitrateKbps)
        assertEquals(RemoteSessionConfig.MIN_BITRATE_KBPS, RemoteTunnelProxy.clampSpecToRelayCap(spec, 500).bitrateKbps)
    }

    @Test
    fun pinAndSniValidatorsRejectMalformedOrIpLiterals() {
        val validPin = "a".repeat(64)
        assertEquals(validPin, RemoteTunnelProtocol.normalizePinHex("A".repeat(64)))
        assertNull(RemoteTunnelProtocol.normalizePinHex("short"))
        assertNull(RemoteTunnelProtocol.normalizePinHex("z".repeat(64)))

        assertTrue(RemoteTunnelProtocol.constantTimeEquals(validPin, validPin))
        assertFalse(RemoteTunnelProtocol.constantTimeEquals(validPin, "b".repeat(64)))

        assertTrue(RemoteTunnelProtocol.isValidSniHostname("catremote-v1.internal"))
        assertFalse(RemoteTunnelProtocol.isValidSniHostname(""))
        assertFalse(RemoteTunnelProtocol.isValidSniHostname("-bad.internal"))
        assertFalse(RemoteTunnelProtocol.isValidSniHostname("a..b.internal"))
        assertFalse(RemoteTunnelProtocol.isValidSniHostname(".leading.internal"))
        assertFalse(RemoteTunnelProtocol.isValidSniHostname("127.0.0.1"))
        assertFalse(RemoteTunnelProtocol.isValidSniHostname("::1"))
    }

    @Test
    fun udpPeerTableMapsIndependentStreamsAndEvictsLru() {
        val table = RemoteTunnelProtocol.UdpPeerTable(maxEntries = 2)
        val loopback = InetAddress.getByName("127.0.0.1")

        val p1 = table.getOrAllocate(loopback, 50001, nowMs = 100L)
        val p2 = table.getOrAllocate(loopback, 50002, nowMs = 200L)
        assertEquals(p1.streamId, table.getOrAllocate(loopback, 50001, nowMs = 300L).streamId)

        val p3 = table.getOrAllocate(loopback, 50003, nowMs = 400L)
        assertNotNull(table.lookupByStreamId(p1.streamId))
        assertNull(table.lookupByStreamId(p2.streamId))
        assertEquals(50003, table.lookupByStreamId(p3.streamId)?.port)
    }

    @Test
    fun launchSpecPreservesRelayPinAndNodeIdAcrossJsonRoundTrip() {
        val pin = "0123456789abcdef".repeat(4)
        val spec = RemoteSessionConfig.SessionLaunchSpec(
            deviceId = "dev_main",
            deviceName = "开发机",
            hostAddress = "203.0.113.10",
            transport = RemoteSessionConfig.TransportKind.RELAY_443,
            relayHost = "203.0.113.10",
            relayPort = 443,
            relaySni = "catremote-v1.internal",
            relayCertSha256 = pin,
            relayNodeId = "relay-node-1",
            ticket = "signed.ticket",
        )
        val parsed = RemoteSessionConfig.parseLaunchSpec(spec.toJson().toString())
        assertNotNull(parsed)
        assertEquals(pin, parsed!!.relayCertSha256)
        assertEquals("relay-node-1", parsed.relayNodeId)
        assertEquals("catremote-v1.internal", parsed.relaySni)
        assertEquals("signed.ticket", parsed.ticket)
    }

    @Test
    fun relayTunnelSessionEnforcesTlsPinAndGracefulTcpHalfCloseAndUdpLoopback() {
        // Generate ephemeral self-signed X.509 certificate for real TLS 1.3 loopback relay test
        val kpg = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, SecureRandom()) }
        val kp = kpg.generateKeyPair()
        val now = Date()
        val certHolder = JcaX509v3CertificateBuilder(
            X500Name("CN=catremote-v1.internal"),
            BigInteger.ONE,
            Date(now.time - 60_000L),
            Date(now.time + 86_400_000L),
            X500Name("CN=catremote-v1.internal"),
            kp.public,
        ).build(JcaContentSignerBuilder("SHA256withRSA").build(kp.private))
        val cert: X509Certificate = JcaX509CertificateConverter().getCertificate(certHolder)
        val realPin = RemoteTunnelProtocol.sha256Hex(cert.encoded)

        val ks = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null, null)
            setKeyEntry("relay", kp.private, "testpass".toCharArray(), arrayOf(cert))
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(ks, "testpass".toCharArray())
        }
        val srvCtx = SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, null, SecureRandom()) }
        val sslServer = srvCtx.serverSocketFactory.createServerSocket(0, 8, InetAddress.getByName("127.0.0.1")) as SSLServerSocket

        // Pick two free ephemeral loopback ports for TCP & UDP tunnel mapping
        val freeTcpPort = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }
        val freeUdpPort = DatagramSocket(0, InetAddress.getByName("127.0.0.1")).use { it.localPort }

        val badPinClientBlocked = CountDownLatch(1)
        val serverThread = Thread {
            // Connection 1: bad-pin client MUST fail TLS handshake before sending any CRMT1 bytes
            try {
                (sslServer.accept() as SSLSocket).use { s ->
                    s.soTimeout = 3_000
                    try {
                        s.startHandshake()
                        s.inputStream.read()
                    } catch (_: Exception) {
                        badPinClientBlocked.countDown()
                    }
                }
            } catch (_: Exception) {
            }

            // Connection 2: valid-pin client completes CRMT1 handshake + short TCP response + UDP echo
            try {
                (sslServer.accept() as SSLSocket).use { s ->
                    s.soTimeout = 5_000
                    val input = s.inputStream
                    val out = s.outputStream
                    val magic = ByteArray(6)
                    var read = 0
                    while (read < 6) read += input.read(magic, read, 6 - read)
                    val lenBuf = ByteArray(4)
                    read = 0
                    while (read < 4) read += input.read(lenBuf, read, 4 - read)
                    val jsonLen = ((lenBuf[0].toInt() and 0xFF) shl 24) or
                        ((lenBuf[1].toInt() and 0xFF) shl 16) or
                        ((lenBuf[2].toInt() and 0xFF) shl 8) or
                        (lenBuf[3].toInt() and 0xFF)
                    val reqJson = ByteArray(jsonLen)
                    read = 0
                    while (read < jsonLen) read += input.read(reqJson, read, jsonLen - read)

                    val reply = """{"ok":true,"paired":true,"sid":"rsess_test","cap_kbps":18000}""".toByteArray(Charsets.UTF_8)
                    val hdr = byteArrayOf(0, 0, ((reply.size ushr 8) and 0xFF).toByte(), (reply.size and 0xFF).toByte())
                    out.write(hdr)
                    out.write(reply)
                    out.flush()

                    while (!s.isClosed) {
                        val f = RemoteTunnelProtocol.readRelayFrame(input) ?: break
                        if (f.flags == RemoteTunnelProtocol.FLAG_PING) {
                            out.write(RemoteTunnelProtocol.encodeRelayFrame(RemoteTunnelProtocol.FLAG_PONG, f.payload))
                            out.flush()
                            continue
                        }
                        val mux = RemoteTunnelProtocol.decodeMuxPayload(f.payload) ?: continue
                        if (mux.op == RemoteTunnelProtocol.MUX_OP_TCP_DATA) {
                            // Immediately reply with full payload + TCP_CLOSE (simulates short-lived HTTP/RTSP!)
                            val respBytes = "HTTP/1.1 200 OK\r\n\r\n<root>TAIL_INTACT</root>".toByteArray(Charsets.UTF_8)
                            out.write(
                                RemoteTunnelProtocol.encodeMuxRelayFrame(
                                    RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                                    RemoteTunnelProtocol.MUX_OP_TCP_DATA,
                                    mux.targetPort,
                                    mux.streamId,
                                    respBytes,
                                )
                            )
                            out.write(
                                RemoteTunnelProtocol.encodeMuxRelayFrame(
                                    RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                                    RemoteTunnelProtocol.MUX_OP_TCP_CLOSE,
                                    mux.targetPort,
                                    mux.streamId,
                                )
                            )
                            out.flush()
                        } else if (mux.op == RemoteTunnelProtocol.MUX_OP_UDP_DGRAM) {
                            val echo = ("ECHO:" + String(mux.body, Charsets.UTF_8)).toByteArray(Charsets.UTF_8)
                            out.write(
                                RemoteTunnelProtocol.encodeMuxRelayFrame(
                                    RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                                    RemoteTunnelProtocol.MUX_OP_UDP_DGRAM,
                                    mux.targetPort,
                                    mux.streamId,
                                    echo,
                                )
                            )
                            out.flush()
                        }
                    }
                }
            } catch (_: Exception) {
            }
        }.apply { isDaemon = true; start() }

        try {
            // 1. Negative test: mismatched leaf pin MUST be rejected before sending handshake
            val badSession = RemoteTunnelProxy.RelayTunnelSession(
                deviceId = "dev_test",
                relayHost = "127.0.0.1",
                relayPort = sslServer.localPort,
                relaySni = "catremote-v1.internal",
                expectedCertSha256 = "0".repeat(64),
                ticket = "t_bad",
                httpPort = freeTcpPort,
                httpsPort = freeTcpPort,
                bindLoopbackPorts = false,
                connectTimeoutMs = 3_000,
                pairTimeoutMs = 3_000,
            )
            try {
                badSession.start()
                fail("Expected TLS pin mismatch to fail")
            } catch (_: IOException) {
                // expected
            } finally {
                badSession.close()
            }
            assertTrue(badPinClientBlocked.await(3, TimeUnit.SECONDS))

            // 2. Positive test: valid pin + TCP graceful half-close preserves full tail bytes + UDP echo works
            val goodSession = RemoteTunnelProxy.RelayTunnelSession(
                deviceId = "dev_test",
                relayHost = "127.0.0.1",
                relayPort = sslServer.localPort,
                relaySni = "catremote-v1.internal",
                expectedCertSha256 = realPin,
                ticket = "t_good",
                httpPort = freeTcpPort,
                httpsPort = freeTcpPort,
                tcpPortsOverride = listOf(freeTcpPort),
                udpPortsOverride = listOf(freeUdpPort),
                connectTimeoutMs = 4_000,
                pairTimeoutMs = 4_000,
            )
            try {
                goodSession.start()
                assertTrue(goodSession.isAlive())
                assertEquals("rsess_test", goodSession.sid)
                assertEquals(18_000, goodSession.capKbps)

                // TCP short-lived HTTP request: must read entire response tail cleanly until EOF (no RST!)
                Socket("127.0.0.1", freeTcpPort).use { sock ->
                    sock.soTimeout = 4_000
                    sock.outputStream.write("GET /serverinfo HTTP/1.1\r\n\r\n".toByteArray(Charsets.UTF_8))
                    sock.outputStream.flush()
                    val respText = sock.inputStream.readBytes().toString(Charsets.UTF_8)
                    assertTrue("Expected intact tail bytes, got: $respText", respText.contains("<root>TAIL_INTACT</root>"))
                }

                // UDP echo through multiplexed 443 tunnel
                DatagramSocket().use { udpClient ->
                    udpClient.soTimeout = 4_000
                    val msg = "PING_UDP_443".toByteArray(Charsets.UTF_8)
                    udpClient.send(DatagramPacket(msg, msg.size, InetAddress.getByName("127.0.0.1"), freeUdpPort))
                    val recvBuf = ByteArray(256)
                    val recvPkt = DatagramPacket(recvBuf, recvBuf.size)
                    udpClient.receive(recvPkt)
                    val got = String(recvPkt.data, 0, recvPkt.length, Charsets.UTF_8)
                    assertEquals("ECHO:PING_UDP_443", got)
                }
            } finally {
                goodSession.close()
                assertFalse(goodSession.isAlive())
            }
        } finally {
            try {
                sslServer.close()
            } catch (_: Exception) {
            }
            serverThread.join(1_500)
        }
    }
}
