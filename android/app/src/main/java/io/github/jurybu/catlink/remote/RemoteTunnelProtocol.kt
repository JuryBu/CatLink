package io.github.jurybu.catlink.remote

import org.json.JSONObject
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/**
 * Pure-Kotlin wire protocol implementation for CatLink Stage 4 zero-TUN 5G remote relay
 * (`CRMT1` handshake + 5-byte dual-priority outer frame + 8-byte `CRMT-MUX-V1` sub-frame).
 *
 * Strictly byte-for-byte aligned with `mcps/cloud-relay/src/remote-tunnel.mjs` and
 * `APP_GATEWAY_CONTRACT.md` §11.4.
 */
object RemoteTunnelProtocol {

    val WIRE_MAGIC = byteArrayOf(
        'C'.code.toByte(),
        'R'.code.toByte(),
        'M'.code.toByte(),
        'T'.code.toByte(),
        '1'.code.toByte(),
        0,
    )

    const val FLAG_HIGH_PRIO: Byte = 0x00
    const val FLAG_VIDEO_DROPPABLE: Byte = 0x01
    const val FLAG_PING: Byte = 0x80.toByte()
    const val FLAG_PONG: Byte = 0x81.toByte()

    const val MUX_OP_TCP_OPEN: Byte = 0x01
    const val MUX_OP_TCP_DATA: Byte = 0x02
    const val MUX_OP_TCP_CLOSE: Byte = 0x03
    const val MUX_OP_UDP_DGRAM: Byte = 0x04

    const val MAX_HANDSHAKE_REPLY_BYTES = 4_096
    const val MAX_DATA_FRAME_BYTES = 65_536
    const val MUX_HEADER_BYTES = 8
    const val MAX_MUX_BODY_BYTES = MAX_DATA_FRAME_BYTES - MUX_HEADER_BYTES // 65_528
    const val MAX_UDP_PAYLOAD_BYTES = 65_507

    const val DEFAULT_VIDEO_UDP_PORT = 47998
    val DEFAULT_TCP_PORTS = listOf(47984, 47989, 48010)
    val DEFAULT_UDP_PORTS = listOf(47998, 47999, 48000, 48002, 48010)

    private val PIN_HEX_REGEX = Regex("^[a-f0-9]{64}$")

    data class HandshakeReply(
        val ok: Boolean,
        val paired: Boolean,
        val sid: String,
        val capKbps: Int,
        val errorCode: String,
        val errorMessage: String,
    )

    data class RelayFrame(
        val flags: Byte,
        val payload: ByteArray,
    )

    data class MuxFrame(
        val op: Byte,
        val targetPort: Int,
        val streamId: Int,
        val body: ByteArray,
    )

    fun normalizePinHex(raw: String?): String? {
        val clean = raw?.trim()?.lowercase().orEmpty()
        return if (PIN_HEX_REGEX.matches(clean)) clean else null
    }

    fun isValidSniHostname(sni: String?): Boolean {
        val clean = sni?.trim().orEmpty()
        if (clean.isEmpty() || clean.length > 253) return false
        if (clean.contains(':') || clean.all { it in '0'..'9' || it == '.' }) return false
        return clean.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' || it == '.' }
    }

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            sb.append(String.format("%02x", b.toInt() and 0xFF))
        }
        return sb.toString()
    }

    fun constantTimeEquals(a: String, b: String): Boolean {
        val ab = a.toByteArray(Charsets.UTF_8)
        val bb = b.toByteArray(Charsets.UTF_8)
        return MessageDigest.isEqual(ab, bb)
    }

    fun buildClientHandshakeBytes(ticket: String): ByteArray {
        val body = JSONObject()
            .put("role", "client")
            .put("ticket", ticket)
            .toString()
            .toByteArray(Charsets.UTF_8)
        val out = ByteArray(WIRE_MAGIC.size + 4 + body.size)
        System.arraycopy(WIRE_MAGIC, 0, out, 0, WIRE_MAGIC.size)
        writeU32BE(out, WIRE_MAGIC.size, body.size)
        System.arraycopy(body, 0, out, WIRE_MAGIC.size + 4, body.size)
        return out
    }

    fun parseHandshakeReplyJson(jsonBytes: ByteArray): HandshakeReply {
        val obj = JSONObject(String(jsonBytes, Charsets.UTF_8))
        return HandshakeReply(
            ok = obj.optBoolean("ok", false),
            paired = obj.optBoolean("paired", false),
            sid = obj.optString("sid", ""),
            capKbps = obj.optInt("cap_kbps", 0),
            errorCode = obj.optString("error_code", ""),
            errorMessage = obj.optString("error_message", ""),
        )
    }

    @Throws(IOException::class)
    fun readHandshakeReply(input: InputStream): HandshakeReply {
        val lenBuf = ByteArray(4)
        readFullyStrict(input, lenBuf, 0, 4)
        val replyLen = readU32BE(lenBuf, 0)
        if (replyLen <= 0 || replyLen > MAX_HANDSHAKE_REPLY_BYTES) {
            throw IOException("Invalid remote relay handshake reply length: $replyLen")
        }
        val body = ByteArray(replyLen)
        readFullyStrict(input, body, 0, replyLen)
        return try {
            parseHandshakeReplyJson(body)
        } catch (e: Exception) {
            throw IOException("Malformed remote relay handshake JSON: ${e.message}", e)
        }
    }

    fun encodeRelayFrame(
        flags: Byte,
        payload: ByteArray,
        offset: Int = 0,
        length: Int = payload.size,
    ): ByteArray {
        require(length in 0..MAX_DATA_FRAME_BYTES) {
            "Remote relay frame ($length B) exceeds $MAX_DATA_FRAME_BYTES B"
        }
        val out = ByteArray(5 + length)
        out[0] = flags
        writeU32BE(out, 1, length)
        if (length > 0) {
            System.arraycopy(payload, offset, out, 5, length)
        }
        return out
    }

    /**
     * Single-allocation relay + mux encoder for the hot 120Hz streaming path.
     */
    fun encodeMuxRelayFrame(
        flags: Byte,
        op: Byte,
        targetPort: Int,
        streamId: Int,
        body: ByteArray? = null,
        bodyOffset: Int = 0,
        bodyLength: Int = body?.size ?: 0,
    ): ByteArray {
        val len = if (body == null) 0 else bodyLength
        require(len in 0..MAX_MUX_BODY_BYTES) {
            "Mux body ($len B) exceeds $MAX_MUX_BODY_BYTES B"
        }
        val payloadLen = MUX_HEADER_BYTES + len
        val out = ByteArray(5 + payloadLen)
        out[0] = flags
        writeU32BE(out, 1, payloadLen)
        out[5] = op
        out[6] = 0
        out[7] = ((targetPort ushr 8) and 0xFF).toByte()
        out[8] = (targetPort and 0xFF).toByte()
        writeU32BE(out, 9, streamId)
        if (body != null && len > 0) {
            System.arraycopy(body, bodyOffset, out, 13, len)
        }
        return out
    }

    fun decodeMuxPayload(payload: ByteArray): MuxFrame? {
        if (payload.size < MUX_HEADER_BYTES) return null
        val op = payload[0]
        val targetPort = ((payload[2].toInt() and 0xFF) shl 8) or (payload[3].toInt() and 0xFF)
        val streamId = readU32BE(payload, 4)
        val bodyLen = payload.size - MUX_HEADER_BYTES
        val body = if (bodyLen > 0) payload.copyOfRange(MUX_HEADER_BYTES, payload.size) else ByteArray(0)
        return MuxFrame(op = op, targetPort = targetPort, streamId = streamId, body = body)
    }

    /**
     * Reads one complete 5-byte-framed relay message from a blocking stream.
     * Returns null on clean EOF at a frame boundary; throws IOException on mid-frame EOF or >64KiB.
     */
    @Throws(IOException::class)
    fun readRelayFrame(input: InputStream): RelayFrame? {
        val first = input.read()
        if (first < 0) return null
        val hdr = ByteArray(5)
        hdr[0] = first.toByte()
        readFullyStrict(input, hdr, 1, 4)
        val flags = hdr[0]
        val payloadLen = readU32BE(hdr, 1)
        if (payloadLen < 0 || payloadLen > MAX_DATA_FRAME_BYTES) {
            throw IOException("Inbound relay frame length $payloadLen exceeds max $MAX_DATA_FRAME_BYTES")
        }
        val payload = ByteArray(payloadLen)
        if (payloadLen > 0) {
            readFullyStrict(input, payload, 0, payloadLen)
        }
        return RelayFrame(flags = flags, payload = payload)
    }

    @Throws(IOException::class)
    private fun readFullyStrict(input: InputStream, buf: ByteArray, offset: Int, len: Int) {
        var pos = 0
        while (pos < len) {
            val n = input.read(buf, offset + pos, len - pos)
            if (n < 0) throw EOFException("Unexpected EOF after $pos/$len bytes")
            pos += n
        }
    }

    private fun writeU32BE(dst: ByteArray, offset: Int, value: Int) {
        dst[offset] = ((value ushr 24) and 0xFF).toByte()
        dst[offset + 1] = ((value ushr 16) and 0xFF).toByte()
        dst[offset + 2] = ((value ushr 8) and 0xFF).toByte()
        dst[offset + 3] = (value and 0xFF).toByte()
    }

    private fun readU32BE(src: ByteArray, offset: Int): Int =
        ((src[offset].toInt() and 0xFF) shl 24) or
            ((src[offset + 1].toInt() and 0xFF) shl 16) or
            ((src[offset + 2].toInt() and 0xFF) shl 8) or
            (src[offset + 3].toInt() and 0xFF)

    /**
     * Dual-priority bounded outbound queue preventing 5G head-of-line blocking:
     * - High-priority frames (TCP control, UDP input/audio, Ping/Pong) always drain before video.
     * - Droppable video frames (UDP 47998) evict the OLDEST queued frame when congested so
     *   mouse/keyboard interaction remains crisp under cellular jitter.
     */
    class DualPriorityFrameQueue(
        private val maxVideoFrames: Int = 64,
        private val maxVideoBytes: Int = 256 * 1024,
        private val maxHighFrames: Int = 512,
    ) {
        private val lock = ReentrantLock()
        private val notEmpty = lock.newCondition()
        private val notFullHigh = lock.newCondition()

        private val highQueue = ArrayDeque<ByteArray>()
        private val videoQueue = ArrayDeque<ByteArray>()
        private var videoBytes = 0
        private var closed = false
        private var droppedVideoCount = 0L

        fun droppedVideoFrames(): Long = lock.withLock { droppedVideoCount }

        fun enqueue(flags: Byte, encodedFrame: ByteArray): Boolean {
            lock.withLock {
                if (closed) return false
                if (flags == FLAG_VIDEO_DROPPABLE) {
                    val len = encodedFrame.size
                    while (
                        videoQueue.size >= maxVideoFrames ||
                        (videoBytes + len > maxVideoBytes && videoQueue.isNotEmpty())
                    ) {
                        val evicted = videoQueue.pollFirst() ?: break
                        videoBytes = (videoBytes - evicted.size).coerceAtLeast(0)
                        droppedVideoCount += 1L
                    }
                    videoQueue.addLast(encodedFrame)
                    videoBytes += len
                    notEmpty.signal()
                    return true
                }
                while (!closed && highQueue.size >= maxHighFrames) {
                    try {
                        notFullHigh.await()
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        return false
                    }
                }
                if (closed) return false
                highQueue.addLast(encodedFrame)
                notEmpty.signal()
                return true
            }
        }

        fun takeNext(): ByteArray? {
            lock.withLock {
                while (!closed && highQueue.isEmpty() && videoQueue.isEmpty()) {
                    try {
                        notEmpty.await()
                    } catch (_: InterruptedException) {
                        Thread.currentThread().interrupt()
                        return null
                    }
                }
                if (closed) return null
                if (highQueue.isNotEmpty()) {
                    val next = highQueue.pollFirst()
                    notFullHigh.signalAll()
                    return next
                }
                val v = videoQueue.pollFirst()
                if (v != null) {
                    videoBytes = (videoBytes - v.size).coerceAtLeast(0)
                }
                return v
            }
        }

        fun close() {
            lock.withLock {
                if (closed) return
                closed = true
                highQueue.clear()
                videoQueue.clear()
                videoBytes = 0
                notEmpty.signalAll()
                notFullHigh.signalAll()
            }
        }
    }

    /**
     * Per-port bounded LRU UDP peer table mapping local loopback client endpoints (`ip:port`)
     * to independent 32-bit `streamId`s so multiple Moonlight sockets never cross streams.
     */
    class UdpPeerTable(private val maxEntries: Int = 32) {
        data class PeerEntry(
            val streamId: Int,
            val key: String,
            val address: InetAddress,
            val port: Int,
            var lastSeenMs: Long,
        )

        private val lock = Any()
        private val peerToEntry = LinkedHashMap<String, PeerEntry>()
        private val streamToEntry = HashMap<Int, PeerEntry>()
        private var nextStreamId = 0

        fun getOrAllocate(address: InetAddress, port: Int, nowMs: Long = System.currentTimeMillis()): PeerEntry {
            val key = "${address.hostAddress}:$port"
            synchronized(lock) {
                val existing = peerToEntry[key]
                if (existing != null) {
                    existing.lastSeenMs = nowMs
                    return existing
                }
                if (peerToEntry.size >= maxEntries) {
                    var oldestKey: String? = null
                    var oldestTs = Long.MAX_VALUE
                    for ((k, v) in peerToEntry) {
                        if (v.lastSeenMs < oldestTs) {
                            oldestTs = v.lastSeenMs
                            oldestKey = k
                        }
                    }
                    if (oldestKey != null) {
                        val evicted = peerToEntry.remove(oldestKey)
                        if (evicted != null) {
                            streamToEntry.remove(evicted.streamId)
                        }
                    }
                }
                nextStreamId += 1
                if (nextStreamId == 0) nextStreamId = 1
                val created = PeerEntry(
                    streamId = nextStreamId,
                    key = key,
                    address = address,
                    port = port,
                    lastSeenMs = nowMs,
                )
                peerToEntry[key] = created
                streamToEntry[created.streamId] = created
                return created
            }
        }

        fun lookupByStreamId(streamId: Int): PeerEntry? = synchronized(lock) { streamToEntry[streamId] }

        fun clear() = synchronized(lock) {
            peerToEntry.clear()
            streamToEntry.clear()
        }
    }
}
