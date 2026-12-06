package io.github.jurybu.catlink.remote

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
import java.net.InetAddress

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

        // Read back a simulated relay reply framed with u32_be length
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

        // Clean EOF at frame boundary returns null
        assertNull(RemoteTunnelProtocol.readRelayFrame(ByteArrayInputStream(ByteArray(0))))

        // Malicious > 65536B frame header must throw IOException immediately
        val bogusHdr = byteArrayOf(0x00, 0x00, 0x02, 0x00, 0x00) // 131072 bytes
        try {
            RemoteTunnelProtocol.readRelayFrame(ByteArrayInputStream(bogusHdr))
            fail("Expected IOException for oversized relay frame")
        } catch (_: IOException) {
            // expected
        }
    }

    @Test
    fun dualPriorityQueueDrainsHighPriorityFirstAndEvictsOldestVideoFrames() {
        val q = RemoteTunnelProtocol.DualPriorityFrameQueue(
            maxVideoFrames = 3,
            maxVideoBytes = 1024,
            maxHighFrames = 16,
        )
        // Enqueue 5 droppable video frames -> oldest 2 evicted, newest 3 kept
        for (i in 1..5) {
            assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_VIDEO_DROPPABLE, byteArrayOf(i.toByte())))
        }
        assertEquals(2L, q.droppedVideoFrames())

        // Enqueue high-priority control/mouse packet -> MUST dequeue ahead of all queued video
        val mousePkt = byteArrayOf(99)
        assertTrue(q.enqueue(RemoteTunnelProtocol.FLAG_HIGH_PRIO, mousePkt))

        assertArrayEquals(mousePkt, q.takeNext())
        assertArrayEquals(byteArrayOf(3), q.takeNext())
        assertArrayEquals(byteArrayOf(4), q.takeNext())
        assertArrayEquals(byteArrayOf(5), q.takeNext())

        q.close()
        assertFalse(q.enqueue(RemoteTunnelProtocol.FLAG_HIGH_PRIO, byteArrayOf(1)))
        assertNull(q.takeNext())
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

        // Adding 3rd peer must evict p2 (oldest lastSeenMs = 200L), keeping refreshed p1 (300L)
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
            relayNodeId = "aliyun-hz-1",
            ticket = "signed.ticket",
        )
        val parsed = RemoteSessionConfig.parseLaunchSpec(spec.toJson().toString())
        assertNotNull(parsed)
        assertEquals(pin, parsed!!.relayCertSha256)
        assertEquals("aliyun-hz-1", parsed.relayNodeId)
        assertEquals("catremote-v1.internal", parsed.relaySni)
        assertEquals("signed.ticket", parsed.ticket)
    }
}
