package io.github.jurybu.catlink.adb

import io.github.jurybu.catlink.remote.RemoteTunnelProtocol
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.math.BigInteger
import java.net.InetAddress
import java.net.ServerSocket
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.Date
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket

class AdbReverseRelayProtocolTest {

    private fun readFully(input: InputStream, buf: ByteArray) {
        var pos = 0
        while (pos < buf.size) {
            val n = input.read(buf, pos, buf.size - pos)
            if (n < 0) throw IOException("Unexpected EOF at $pos/${buf.size}")
            pos += n
        }
    }

    private fun readNextMuxFrameSkippingKeepalive(
        input: InputStream,
        output: java.io.OutputStream,
    ): RemoteTunnelProtocol.MuxFrame {
        while (true) {
            val frame = RemoteTunnelProtocol.readRelayFrame(input)
                ?: throw IOException("Relay stream closed unexpectedly")
            if (frame.flags == RemoteTunnelProtocol.FLAG_PING) {
                output.write(RemoteTunnelProtocol.encodeRelayFrame(RemoteTunnelProtocol.FLAG_PONG, frame.payload))
                output.flush()
                continue
            }
            if (frame.flags == RemoteTunnelProtocol.FLAG_PONG) {
                continue
            }
            val mux = RemoteTunnelProtocol.decodeMuxPayload(frame.payload)
            if (mux != null) return mux
        }
    }

    @Test
    fun twoPhaseHandshakeWhitelistForwardingBlockedPortRejectionTlsPinAndCleanClose() {
        // 1. Generate ephemeral self-signed X.509 certificate for real TLS loopback relay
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
        val sslServer = srvCtx.serverSocketFactory.createServerSocket(
            0,
            8,
            InetAddress.getByName("127.0.0.1"),
        ) as SSLServerSocket

        // 2. Start two local loopback TCP servers: one allowlisted echo server, one strictly blocked server
        val allowedEchoServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val blockedServer = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val allowedPort = allowedEchoServer.localPort
        val blockedPort = blockedServer.localPort
        val blockedAcceptedCount = AtomicInteger(0)

        val allowedThread = Thread({
            while (!allowedEchoServer.isClosed) {
                val client = try {
                    allowedEchoServer.accept()
                } catch (_: IOException) {
                    break
                }
                try {
                    client.use { sock ->
                        sock.soTimeout = 4_000
                        val reqBytes = sock.inputStream.readBytes()
                        val reply = ("ADB_ECHO:" + String(reqBytes, Charsets.UTF_8)).toByteArray(Charsets.UTF_8)
                        sock.outputStream.write(reply)
                        sock.outputStream.flush()
                    }
                } catch (_: IOException) {
                }
            }
        }, "test-adb-allowed-echo").apply { isDaemon = true; start() }

        val blockedThread = Thread({
            while (!blockedServer.isClosed) {
                val client = try {
                    blockedServer.accept()
                } catch (_: IOException) {
                    break
                }
                blockedAcceptedCount.incrementAndGet()
                try {
                    client.close()
                } catch (_: Exception) {
                }
            }
        }, "test-adb-blocked-srv").apply { isDaemon = true; start() }

        val badPinBlockedLatch = CountDownLatch(1)
        val phase1ReturnedLatch = CountDownLatch(1)
        val serverDoneLatch = CountDownLatch(1)
        val serverErrorRef = AtomicReference<Throwable?>(null)

        val relayServerThread = Thread({
            // Connection 1: wrong TLS pin must fail before any CRMT1 handshake bytes arrive
            try {
                (sslServer.accept() as SSLSocket).use { s ->
                    s.soTimeout = 3_000
                    try {
                        s.startHandshake()
                        val b = s.inputStream.read()
                        if (b < 0) badPinBlockedLatch.countDown()
                    } catch (_: Exception) {
                        badPinBlockedLatch.countDown()
                    }
                }
            } catch (_: Exception) {
            }

            // Connection 2: valid host handshake -> deferred pairing -> blocked port reject + allowed port echo
            try {
                (sslServer.accept() as SSLSocket).use { s ->
                    s.soTimeout = 6_000
                    val input = s.inputStream
                    val out = s.outputStream

                    val magic = ByteArray(6)
                    readFully(input, magic)
                    if (!magic.contentEquals(RemoteTunnelProtocol.WIRE_MAGIC)) {
                        throw AssertionError("Invalid CRMT1 wire magic")
                    }
                    val lenBuf = ByteArray(4)
                    readFully(input, lenBuf)
                    val jsonLen = ((lenBuf[0].toInt() and 0xFF) shl 24) or
                        ((lenBuf[1].toInt() and 0xFF) shl 16) or
                        ((lenBuf[2].toInt() and 0xFF) shl 8) or
                        (lenBuf[3].toInt() and 0xFF)
                    val hsBytes = ByteArray(jsonLen)
                    readFully(input, hsBytes)
                    val hsJson = JSONObject(String(hsBytes, Charsets.UTF_8))
                    if (hsJson.optString("role") != "host") {
                        throw AssertionError("Expected role='host', got ${hsJson.optString("role")}")
                    }
                    if (hsJson.optString("ticket") != "adb_host_ticket_v1") {
                        throw AssertionError("Unexpected ticket: ${hsJson.optString("ticket")}")
                    }

                    // Wait until caller confirms Phase 1 returned without blocking on pairing reply
                    if (!phase1ReturnedLatch.await(4, TimeUnit.SECONDS)) {
                        throw AssertionError("connectAndRegisterHost blocked waiting for pair reply")
                    }
                    Thread.sleep(40L)

                    // Send pairing reply
                    val reply = """{"ok":true,"paired":true,"sid":"adb_sid_99","cap_kbps":0}"""
                        .toByteArray(Charsets.UTF_8)
                    val replyLenHdr = byteArrayOf(
                        0,
                        0,
                        ((reply.size ushr 8) and 0xFF).toByte(),
                        (reply.size and 0xFF).toByte(),
                    )
                    out.write(replyLenHdr)
                    out.write(reply)
                    out.flush()

                    // Case A: Non-allowlisted port MUST be rejected immediately with MUX_OP_TCP_CLOSE
                    out.write(
                        RemoteTunnelProtocol.encodeMuxRelayFrame(
                            RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                            RemoteTunnelProtocol.MUX_OP_TCP_OPEN,
                            blockedPort,
                            99,
                        )
                    )
                    out.flush()
                    val rejectMux = readNextMuxFrameSkippingKeepalive(input, out)
                    if (rejectMux.op != RemoteTunnelProtocol.MUX_OP_TCP_CLOSE ||
                        rejectMux.targetPort != blockedPort ||
                        rejectMux.streamId != 99
                    ) {
                        throw AssertionError("Expected TCP_CLOSE for blocked port $blockedPort, got $rejectMux")
                    }

                    // Case B: UDP datagram must be ignored safely (ADB is strictly TCP-only)
                    out.write(
                        RemoteTunnelProtocol.encodeMuxRelayFrame(
                            RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                            RemoteTunnelProtocol.MUX_OP_UDP_DGRAM,
                            allowedPort,
                            55,
                            "DROP_UDP".toByteArray(Charsets.UTF_8),
                        )
                    )

                    // Case B2: Malformed MUX_OP_TCP_OPEN with targetPort = 0 must be safely ignored without crashing
                    val badPortMuxPayload = ByteArray(8)
                    badPortMuxPayload[0] = RemoteTunnelProtocol.MUX_OP_TCP_OPEN
                    // targetPort = 0 (bytes 2..3), streamId = 101 (bytes 4..7)
                    badPortMuxPayload[7] = 101
                    out.write(
                        RemoteTunnelProtocol.encodeRelayFrame(
                            RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                            badPortMuxPayload,
                        )
                    )

                    // Case C: Allowlisted port OPEN + immediate DATA + graceful CLOSE -> must echo full payload
                    val adbPayload = "CNXN_ADB_HELLO_WORLD".toByteArray(Charsets.UTF_8)
                    out.write(
                        RemoteTunnelProtocol.encodeMuxRelayFrame(
                            RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                            RemoteTunnelProtocol.MUX_OP_TCP_OPEN,
                            allowedPort,
                            7,
                        )
                    )
                    out.write(
                        RemoteTunnelProtocol.encodeMuxRelayFrame(
                            RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                            RemoteTunnelProtocol.MUX_OP_TCP_DATA,
                            allowedPort,
                            7,
                            adbPayload,
                        )
                    )
                    out.write(
                        RemoteTunnelProtocol.encodeMuxRelayFrame(
                            RemoteTunnelProtocol.FLAG_HIGH_PRIO,
                            RemoteTunnelProtocol.MUX_OP_TCP_CLOSE,
                            allowedPort,
                            7,
                        )
                    )
                    out.flush()

                    val echoed = ByteArrayOutputStream()
                    var sawClose = false
                    while (!sawClose) {
                        val m = readNextMuxFrameSkippingKeepalive(input, out)
                        if (m.streamId != 7 || m.targetPort != allowedPort) continue
                        when (m.op) {
                            RemoteTunnelProtocol.MUX_OP_TCP_DATA -> echoed.write(m.body)
                            RemoteTunnelProtocol.MUX_OP_TCP_CLOSE -> sawClose = true
                        }
                    }
                    val echoedText = echoed.toString(Charsets.UTF_8.name())
                    if (echoedText != "ADB_ECHO:CNXN_ADB_HELLO_WORLD") {
                        throw AssertionError("Unexpected echoed ADB payload: $echoedText")
                    }
                }
            } catch (t: Throwable) {
                serverErrorRef.set(t)
            } finally {
                serverDoneLatch.countDown()
            }
        }, "test-adb-relay-server").apply { isDaemon = true; start() }

        try {
            // Test 1: Bad certificate pin rejected immediately
            val badPinTunnel = AdbReverseRelayTunnel(setOf(allowedPort))
            try {
                badPinTunnel.connectAndRegisterHost(
                    nodes = listOf(
                        AdbRelayNode(
                            nodeId = "relay-bad-pin",
                            host = "127.0.0.1",
                            port = sslServer.localPort,
                            sni = "catremote-v1.internal",
                            certSha256 = "0".repeat(64),
                        )
                    ),
                    defaultSni = "catremote-v1.internal",
                    ticket = "adb_bad_ticket",
                    connectTimeoutMs = 3_000,
                )
                fail("Expected TLS pin mismatch to throw IOException")
            } catch (_: IOException) {
                // expected
            } finally {
                badPinTunnel.close()
            }
            assertTrue("Server should observe TLS rejection before handshake", badPinBlockedLatch.await(3, TimeUnit.SECONDS))

            // Test 2: Two-phase deadlock-free handshake + allowlist forwarding + blocked port gate + close cleanup
            val tunnel = AdbReverseRelayTunnel(setOf(allowedPort))
            val closedCount = AtomicInteger(0)
            val closedLatch = CountDownLatch(1)
            try {
                val invalidPinNode = AdbRelayNode(
                    nodeId = "relay-invalid-pin",
                    host = "127.0.0.1",
                    port = sslServer.localPort,
                    sni = "catremote-v1.internal",
                    certSha256 = "not_a_valid_sha256",
                )
                val validNode = AdbRelayNode(
                    nodeId = "relay-test-1",
                    host = "127.0.0.1",
                    port = sslServer.localPort,
                    sni = "catremote-v1.internal",
                    certSha256 = realPin,
                )

                val selectedNodeId = tunnel.connectAndRegisterHost(
                    nodes = listOf(invalidPinNode, validNode),
                    defaultSni = "catremote-v1.internal",
                    ticket = "adb_host_ticket_v1",
                    connectTimeoutMs = 4_000,
                )
                assertEquals("relay-test-1", selectedNodeId)
                assertEquals("relay-test-1", tunnel.selectedNodeId())

                // Release server to send pair reply while we concurrently invoke Phase 2
                val pairFuture = CompletableFuture<Boolean>()
                Thread({
                    try {
                        tunnel.awaitPairedAndStartLoops(pairTimeoutMs = 4_000) { _ ->
                            closedCount.incrementAndGet()
                            closedLatch.countDown()
                        }
                        pairFuture.complete(true)
                    } catch (t: Throwable) {
                        pairFuture.completeExceptionally(t)
                    }
                }, "test-adb-pair-waiter").apply { isDaemon = true; start() }

                phase1ReturnedLatch.countDown()

                assertTrue(pairFuture.get(5, TimeUnit.SECONDS))
                assertTrue(tunnel.isAlive())
                assertEquals("adb_sid_99", tunnel.sid())

                assertTrue("Relay server assertions timed out", serverDoneLatch.await(6, TimeUnit.SECONDS))
                assertNull("Relay server reported error: ${serverErrorRef.get()}", serverErrorRef.get())
                assertEquals(
                    "Non-allowlisted loopback server must receive zero connections",
                    0,
                    blockedAcceptedCount.get(),
                )
            } finally {
                // Idempotent deterministic close
                tunnel.close()
                tunnel.close()
                assertFalse(tunnel.isAlive())
                assertTrue("onClosed callback should fire", closedLatch.await(2, TimeUnit.SECONDS))
                assertEquals("onClosed callback must fire exactly once", 1, closedCount.get())
            }
        } finally {
            try {
                sslServer.close()
            } catch (_: Exception) {
            }
            try {
                allowedEchoServer.close()
            } catch (_: Exception) {
            }
            try {
                blockedServer.close()
            } catch (_: Exception) {
            }
            relayServerThread.join(1_500)
            allowedThread.join(1_000)
            blockedThread.join(1_000)
        }
    }

    @Test
    fun constructorRejectsEmptyOrOutOfRangeAllowedPorts() {
        val badPortSets = listOf(
            emptySet(),
            setOf(0),
            setOf(80),
            setOf(1023),
            setOf(65536),
            setOf(5555, 443),
        )
        for (bad in badPortSets) {
            var threw = false
            try {
                AdbReverseRelayTunnel(bad).close()
            } catch (_: IllegalArgumentException) {
                threw = true
            }
            assertTrue("Expected IllegalArgumentException for ports=$bad", threw)
        }
    }
}
